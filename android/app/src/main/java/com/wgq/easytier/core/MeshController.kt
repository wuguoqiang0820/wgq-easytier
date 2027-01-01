package com.wgq.easytier.core

import android.content.Context
import android.net.VpnService
import com.easytier.jni.EasyTierJNI
import com.wgq.easytier.data.StateStore
import com.wgq.easytier.model.ConnectUriConfig
import com.wgq.easytier.model.DeviceLease
import com.wgq.easytier.model.MeshProfile
import com.wgq.easytier.model.PortForwardRule
import com.wgq.easytier.model.ServerAccount
import com.wgq.easytier.model.TopoPeer
import com.wgq.easytier.model.TunnelState
import com.wgq.easytier.net.HubApiException
import com.wgq.easytier.net.HubClient
import com.wgq.easytier.vpn.EtdeckKeepAliveService
import com.wgq.easytier.vpn.EtdeckTileService
import com.wgq.easytier.vpn.EtdeckVpnService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import java.util.UUID

data class MeshUiState(
    val deviceId: String = "",
    val hostname: String = "",
    val servers: List<ServerAccount> = emptyList(),
    val selectedServerId: String = "",
    val tunnelState: TunnelState = TunnelState.STOPPED,
    val runningServerId: String = "",
    val runningNoTun: Boolean = false,
    val activeProfile: MeshProfile? = null,
    val peers: List<TopoPeer> = emptyList(),
    val leases: List<DeviceLease> = emptyList(),
    val leasesLoading: Boolean = false,
    val logs: List<String> = emptyList(),
    val busy: Boolean = false,
    val statusMessage: String = "",
    val errorMessage: String = "",
    val pendingConnectUri: ConnectUriConfig? = null,
) {
    val selectedServer: ServerAccount?
        get() = servers.firstOrNull { it.id == selectedServerId } ?: servers.firstOrNull()

    val isSelectedRunning: Boolean
        get() = tunnelState == TunnelState.RUNNING && selectedServer?.id == runningServerId

    val directP2pCount: Int
        get() = peers.count { it.isDirectP2p }
}

data class TopologySnapshot(
    val running: Boolean,
    val errorMsg: String,
    val peers: List<TopoPeer>,
)

/**
 * Serializes EasyTier JNI lifecycle, Android VpnService / No-TUN keep-alive,
 * 30s background Hub profile/secret hot-sync, and live topology polling.
 */
class MeshController(
    private val context: Context,
    private val store: StateStore,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lifecycleMutex = Mutex()
    private val logBuffer = ArrayDeque<String>(320)

    private var syncJob: Job? = null
    private var topoJob: Job? = null
    private var activeSyncFingerprint: String = ""

    private val _uiState = MutableStateFlow(initialState())
    val uiState: StateFlow<MeshUiState> = _uiState.asStateFlow()

    private fun initialState(): MeshUiState {
        val snap = store.snapshot()
        return MeshUiState(
            deviceId = snap.deviceId,
            hostname = store.deviceHostname(),
            servers = snap.servers,
            selectedServerId = snap.selectedServerId,
        )
    }

    fun appendLog(message: String) {
        val ts = LocalTime.now().format(LOG_TIME_FMT)
        val line = "[$ts] $message"
        synchronized(logBuffer) {
            if (logBuffer.size >= 300) logBuffer.removeFirst()
            logBuffer.addLast(line)
            val copy = logBuffer.toList()
            _uiState.update { it.copy(logs = copy) }
        }
    }

    fun reportError(message: String) {
        if (message.isBlank()) return
        appendLog("错误: $message")
        _uiState.update { it.copy(errorMessage = message) }
    }

    fun clearNotice() {
        _uiState.update { it.copy(statusMessage = "", errorMessage = "") }
    }

    fun setPendingConnectUri(raw: String): Boolean {
        val parsed = HubClient.parseConnectUri(raw) ?: return false
        _uiState.update { it.copy(pendingConnectUri = parsed) }
        appendLog("已解析服务器配置码: ${parsed.host}:${parsed.port} (TOFU 指纹 ${parsed.fingerprint.take(20)}…)")
        return true
    }

    fun consumePendingConnectUri() {
        _uiState.update { it.copy(pendingConnectUri = null) }
    }

    fun selectServer(serverId: String) {
        val snap = store.selectServer(serverId)
        _uiState.update { it.copy(servers = snap.servers, selectedServerId = snap.selectedServerId) }
    }

    fun needsVpnPermission(serverId: String): Boolean {
        val srv = store.snapshot().servers.firstOrNull { it.id == serverId } ?: return false
        if (srv.localNoTun) return false
        return VpnService.prepare(context) != null
    }

    suspend fun loginServer(
        rawEndpoint: String,
        username: String,
        password: String,
        displayName: String,
        expectedFingerprint: String,
    ): Result<ServerAccount> = withContext(Dispatchers.IO) {
        _uiState.update { it.copy(busy = true, errorMessage = "", statusMessage = "") }
        try {
            val (host, port, hubUrl) = HubClient.parseEndpoint(rawEndpoint)

            // Enforce TOFU pinning across re-logins to the same host:port
            val allServers = store.snapshot().servers
            val existingSameHost = allServers.firstOrNull {
                it.host.equals(host, true) && it.hubPort == port && it.certFingerprint.isNotBlank()
            }
            val effectiveExpectedFp = resolveExpectedFingerprint(
                supplied = expectedFingerprint,
                existingPinned = existingSameHost?.certFingerprint.orEmpty(),
            )

            val client = HubClient(hubUrl, expectedFingerprint = effectiveExpectedFp)
            val resp = client.login(username, password)
            val fp = resp.observedFingerprint.ifBlank { effectiveExpectedFp }

            // Immediately request a persistent fixed IPv4 lease bound to this phone's deviceId
            val authedClient = HubClient(hubUrl, token = resp.token, expectedFingerprint = fp)
            val leasedProfile = runCatching {
                authedClient.meshProfileForDevice(store.deviceId(), store.deviceHostname())
            }.getOrElse { resp.profile }

            val existing = allServers.firstOrNull {
                it.host.equals(host, true) && it.hubPort == port && it.username == resp.username
            }
            val account = ServerAccount(
                id = existing?.id ?: "srv_${UUID.randomUUID().toString().replace("-", "").take(12)}",
                name = displayName.trim().ifBlank { existing?.name?.ifBlank { host } ?: host },
                host = host,
                hubPort = port,
                hubUrl = hubUrl,
                certFingerprint = fp,
                username = resp.username,
                role = resp.role,
                sessionToken = resp.token,
                networkName = leasedProfile.networkName,
                assignedIpv4 = leasedProfile.assignedIpv4,
                localNoTun = existing?.localNoTun ?: leasedProfile.defaultClientNoTun,
                localSocks5Proxy = existing?.localSocks5Proxy.orEmpty(),
                enableKcpProxy = existing?.enableKcpProxy ?: leasedProfile.enableKcpProxy,
                enableQuicProxy = existing?.enableQuicProxy ?: leasedProfile.enableQuicProxy,
                disallowedApps = existing?.disallowedApps ?: emptyList(),
                portForwards = existing?.portForwards ?: emptyList(),
            )
            val snap = store.upsertServer(account)
            val saved = snap.servers.firstOrNull { it.id == snap.selectedServerId } ?: account
            appendLog("独立账号登录成功: ${saved.username}@${saved.host}:${saved.hubPort} (IP ${saved.assignedIpv4.ifBlank { "DHCP" }})")
            _uiState.update {
                it.copy(
                    servers = snap.servers,
                    selectedServerId = snap.selectedServerId,
                    activeProfile = leasedProfile,
                    busy = false,
                    statusMessage = "已登录 ${saved.username}@${saved.host}",
                )
            }
            Result.success(saved)
        } catch (t: CancellationException) {
            _uiState.update { it.copy(busy = false) }
            throw t
        } catch (t: Throwable) {
            val msg = t.message ?: t.toString()
            appendLog("登录失败: $msg")
            _uiState.update { it.copy(busy = false, errorMessage = msg) }
            Result.failure(t)
        }
    }

    fun connectAsync(serverId: String) {
        scope.launch { connect(serverId) }
    }

    suspend fun connect(serverId: String): Result<Unit> = lifecycleMutex.withLock {
        _uiState.update { it.copy(busy = true, tunnelState = TunnelState.CONNECTING, errorMessage = "", statusMessage = "") }
        try {
            val account = store.snapshot().servers.firstOrNull { it.id == serverId }
                ?: throw IllegalStateException("找不到对应的服务器记录")
            if (!account.isLoggedIn) {
                throw IllegalStateException("当前服务器未登录，请先使用独立账号登录")
            }

            // Ensure any previous EasyTier instance + TUN is torn down cleanly and waited on first
            stopLocked("切换/重连前清理旧实例")

            val hubClient = HubClient(account.hubUrl, account.sessionToken, account.certFingerprint)
            val profile = hubClient.meshProfileForDevice(store.deviceId(), store.deviceHostname())
            if (profile.networkName.isBlank() || profile.networkSecret.isBlank()) {
                throw IllegalStateException("远端 Hub 返回的共享内网配置不完整")
            }
            if (!account.localNoTun && profile.assignedIpv4.isBlank()) {
                throw IllegalStateException("TUN 模式需要固定虚拟 IP，但远端未分配 assignedIpv4；可先切换至 No-TUN 模式或检查租约配额")
            }

            val updatedSnap = store.updateServer(account.id) {
                it.copy(networkName = profile.networkName, assignedIpv4 = profile.assignedIpv4)
            }
            val latestAccount = updatedSnap.servers.first { it.id == account.id }

            val toml = TomlRenderer.renderClientToml(
                instanceName = TomlRenderer.MAIN_INSTANCE_NAME,
                hostname = store.deviceHostname(),
                account = latestAccount,
                profile = profile,
                noTun = latestAccount.localNoTun,
            )

            EasyTierJNI.ensureLoaded()
            val parseRc = EasyTierJNI.parseConfig(toml)
            if (parseRc != 0) {
                throw IllegalStateException("EasyTier 配置校验失败: ${EasyTierJNI.getLastError() ?: parseRc}")
            }

            val runRc = EasyTierJNI.runNetworkInstance(toml)
            if (runRc != 0) {
                throw IllegalStateException("启动 EasyTier 实例失败: ${EasyTierJNI.getLastError() ?: runRc}")
            }

            if (latestAccount.localNoTun) {
                val fwdDesc = if (latestAccount.portForwards.isNotEmpty()) {
                    "${latestAccount.portForwards.size} 条端口转发 · ${profile.networkName}"
                } else {
                    "No-TUN 便携模式 · ${profile.networkName}"
                }
                EtdeckKeepAliveService.start(
                    context = context,
                    title = "ETDeck No-TUN 运行中",
                    subtitle = fwdDesc,
                )
                appendLog("已以 No-TUN 模式接入 ${profile.networkName} (${latestAccount.portForwards.size} 条端口转发，不占系统 VPN)")
            } else {
                val routes = mutableListOf(profile.networkCidr)
                routes.addAll(profile.allowedProxyCidrs)
                val tunFd = try {
                    EtdeckVpnService.startAndEstablish(
                        context = context,
                        ipv4 = profile.assignedIpv4,
                        routes = routes,
                        disallowedApps = latestAccount.disallowedApps,
                        title = "ETDeck · ${profile.networkName}",
                        subtitle = "虚拟 IP ${profile.assignedIpv4} · 优先 P2P 直连",
                    )
                } catch (vpnErr: Throwable) {
                    runCatching { EasyTierJNI.deleteNetworkInstance(TomlRenderer.MAIN_INSTANCE_NAME) }
                    throw vpnErr
                }
                val fdRc = EasyTierJNI.setTunFd(TomlRenderer.MAIN_INSTANCE_NAME, tunFd)
                if (fdRc != 0) {
                    val err = EasyTierJNI.getLastError() ?: "rc=$fdRc"
                    runCatching { EasyTierJNI.deleteNetworkInstance(TomlRenderer.MAIN_INSTANCE_NAME) }
                    EtdeckVpnService.closeTunAndStopAndWait(context)
                    throw IllegalStateException("挂载 Android TUN fd 失败: $err")
                }
                appendLog("已以 TUN 模式接入 ${profile.networkName} · IP=${profile.assignedIpv4} · fd=$tunFd")
            }

            activeSyncFingerprint = profile.syncFingerprint()
            _uiState.update {
                it.copy(
                    servers = updatedSnap.servers,
                    tunnelState = TunnelState.RUNNING,
                    runningServerId = latestAccount.id,
                    runningNoTun = latestAccount.localNoTun,
                    activeProfile = profile,
                    busy = false,
                    statusMessage = if (latestAccount.localNoTun) {
                        "已加入 ${profile.networkName} (No-TUN 模式)"
                    } else {
                        "已加入 ${profile.networkName} (${profile.assignedIpv4})"
                    },
                )
            }
            startBackgroundLoops(latestAccount.id)
            EtdeckTileService.requestUpdate(context)
            Result.success(Unit)
        } catch (ce: CancellationException) {
            runCatching { stopLocked("连接操作已取消") }
            _uiState.update { it.copy(tunnelState = TunnelState.STOPPED, runningServerId = "", busy = false) }
            throw ce
        } catch (t: Throwable) {
            val msg = t.message ?: t.toString()
            appendLog("加入共享内网失败: $msg")
            if (t is HubApiException && (t.statusCode == 401 || t.statusCode == 403)) {
                val snap = store.updateServer(serverId) { it.copy(sessionToken = "") }
                _uiState.update { it.copy(servers = snap.servers) }
            }
            _uiState.update {
                it.copy(
                    tunnelState = TunnelState.ERROR,
                    runningServerId = "",
                    busy = false,
                    errorMessage = msg,
                )
            }
            EtdeckTileService.requestUpdate(context)
            Result.failure(t)
        }
    }

    fun disconnectAsync(reason: String = "用户主动断开") {
        scope.launch { disconnect(reason) }
    }

    suspend fun disconnect(reason: String = "用户主动断开") = lifecycleMutex.withLock {
        stopLocked(reason)
        _uiState.update {
            it.copy(
                tunnelState = TunnelState.STOPPED,
                runningServerId = "",
                peers = emptyList(),
                busy = false,
                statusMessage = "已断开共享内网",
            )
        }
        EtdeckTileService.requestUpdate(context)
    }

    fun onSystemVpnRevoked() {
        scope.launch {
            lifecycleMutex.withLock {
                stopLocked("系统已回收 VPN 权限（可能切换到了其他 VPN 应用）")
                _uiState.update {
                    it.copy(
                        tunnelState = TunnelState.STOPPED,
                        runningServerId = "",
                        peers = emptyList(),
                        statusMessage = "系统已断开 VPN，如需与其他 VPN 共存请切换至 No-TUN 模式",
                    )
                }
            }
        }
    }

    /**
     * Critical close-order invariant:
     * 1. Cancel background sync & topology polling (never cancelling the current coroutine itself).
     * 2. Detach TUN fd (`setTunFd(0)`) AND synchronously wait for `deleteNetworkInstance` to stop Rust TUN tasks.
     * 3. Only AFTER Rust has stopped touching the fd, close Android `ParcelFileDescriptor` and wait for stop.
     */
    private suspend fun stopLocked(reason: String) {
        val currentJob = currentCoroutineContext()[Job]
        syncJob?.let { if (it !== currentJob) it.cancel() }
        syncJob = null
        topoJob?.let { if (it !== currentJob) it.cancel() }
        topoJob = null
        activeSyncFingerprint = ""

        runCatching {
            EasyTierJNI.ensureLoaded()
            runCatching { EasyTierJNI.setTunFd(TomlRenderer.MAIN_INSTANCE_NAME, 0) }
            EasyTierJNI.deleteNetworkInstance(TomlRenderer.MAIN_INSTANCE_NAME)
        }
        EtdeckVpnService.closeTunAndStopAndWait(context)
        EtdeckKeepAliveService.stop(context)
        appendLog("已停止内网隧道: $reason")
    }

    private fun startBackgroundLoops(serverId: String) {
        syncJob?.cancel()
        topoJob?.cancel()

        // 1. Live topology & runtime health refresh every 3s from in-process EasyTier JNI
        topoJob = scope.launch {
            while (isActive) {
                refreshTopologyOnce()
                delay(3000)
            }
        }

        // 2. 30s background Hub profile/secret hot-sync (mirrors Go `internal/app/app.go`)
        syncJob = scope.launch {
            while (isActive) {
                delay(30_000)
                val srv = store.snapshot().servers.firstOrNull { it.id == serverId } ?: break
                if (!srv.isLoggedIn) break
                try {
                    val client = HubClient(srv.hubUrl, srv.sessionToken, srv.certFingerprint)
                    val latest = client.meshProfileForDevice(store.deviceId(), store.deviceHostname())
                    val sig = latest.syncFingerprint()
                    if (activeSyncFingerprint.isNotEmpty() && sig != activeSyncFingerprint) {
                        appendLog("检测到远端共享内网配置/密钥变更 (rev=${latest.configRevision})，正在自动热重载…")
                        // Dispatch reload onto an independent coroutine so `stopLocked()` never cancels `connect()`!
                        scope.launch { connect(serverId) }
                        return@launch
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (apiErr: HubApiException) {
                    if (apiErr.statusCode == 401 || apiErr.statusCode == 403) {
                        appendLog("远端账号会话已吊销或停用 (${apiErr.message})，正在断开内网")
                        val snap = store.updateServer(serverId) { it.copy(sessionToken = "") }
                        scope.launch {
                            lifecycleMutex.withLock {
                                stopLocked("账号会话已失效")
                                _uiState.update {
                                    it.copy(
                                        servers = snap.servers,
                                        tunnelState = TunnelState.STOPPED,
                                        runningServerId = "",
                                        peers = emptyList(),
                                        errorMessage = "账号已停用或会话已失效，已自动断开内网",
                                    )
                                }
                            }
                        }
                        return@launch
                    }
                    appendLog("后台配置同步暂时失败（继续保持当前隧道）: ${apiErr.message}")
                } catch (t: Throwable) {
                    appendLog("后台配置同步异常: ${t.message}")
                }
            }
        }
    }

    fun refreshTopologyOnce() {
        runCatching {
            EasyTierJNI.ensureLoaded()
            val raw = EasyTierJNI.collectNetworkInfos(8) ?: return
            val snap = parseTopologySnapshot(
                raw = raw,
                fallbackHostname = store.deviceHostname(),
                runningNoTun = _uiState.value.runningNoTun,
            )
            if (!snap.running && _uiState.value.tunnelState == TunnelState.RUNNING) {
                val errDetail = snap.errorMsg.ifBlank { "EasyTier 内核实例已异常停止" }
                appendLog("检测到内核实例停止运行: $errDetail")
                _uiState.update {
                    it.copy(
                        tunnelState = TunnelState.ERROR,
                        runningServerId = "",
                        peers = snap.peers,
                        errorMessage = errDetail,
                    )
                }
                EtdeckTileService.requestUpdate(context)
                return
            }
            _uiState.update { it.copy(peers = snap.peers) }
        }
    }

    fun updateServerPrefs(
        serverId: String,
        noTun: Boolean? = null,
        socks5Proxy: String? = null,
        enableKcp: Boolean? = null,
        enableQuic: Boolean? = null,
        disallowedApps: List<String>? = null,
        portForwards: List<PortForwardRule>? = null,
        autoReloadIfRunning: Boolean = true,
    ) {
        val snap = store.updateServer(serverId) { srv ->
            srv.copy(
                localNoTun = noTun ?: srv.localNoTun,
                localSocks5Proxy = socks5Proxy ?: srv.localSocks5Proxy,
                enableKcpProxy = enableKcp ?: srv.enableKcpProxy,
                enableQuicProxy = enableQuic ?: srv.enableQuicProxy,
                disallowedApps = disallowedApps ?: srv.disallowedApps,
                portForwards = portForwards ?: srv.portForwards,
            )
        }
        _uiState.update { it.copy(servers = snap.servers, statusMessage = "配置已保存") }
        if (autoReloadIfRunning && _uiState.value.runningServerId == serverId && _uiState.value.tunnelState == TunnelState.RUNNING) {
            val target = snap.servers.firstOrNull { it.id == serverId } ?: return
            if (target.localNoTun || VpnService.prepare(context) == null) {
                appendLog("配置已变更，自动重载共享内网隧道…")
                connectAsync(serverId)
            } else {
                appendLog("已切换为 TUN 模式，需要系统 VPN 授权；先停止旧隧道等待用户授权")
                scope.launch {
                    disconnect("切换至 TUN 模式需重新授予 VPN 权限")
                    _uiState.update {
                        it.copy(statusMessage = "已切换为 TUN 模式，请回到「共享内网」点击「加入共享内网」授予系统 VPN 权限")
                    }
                }
            }
        }
    }

    fun addPortForward(serverId: String, rule: PortForwardRule): String? {
        if (!TomlRenderer.validateHostPort(rule.bindAddr)) {
            return "本地监听地址格式无效，请使用 ip:端口（如 127.0.0.1:22118）"
        }
        if (!TomlRenderer.validateHostPort(rule.dstAddr)) {
            return "目标服务地址格式无效，请使用 虚拟IP:端口（如 10.144.0.10:21118）"
        }
        val srv = store.snapshot().servers.firstOrNull { it.id == serverId } ?: return "未选中服务器"
        val next = srv.portForwards.filterNot {
            it.proto.equals(rule.proto, true) && it.bindAddr.equals(rule.bindAddr, true)
        } + rule
        updateServerPrefs(serverId, portForwards = next)
        appendLog("已添加端口转发: ${rule.proto} ${rule.bindAddr} -> ${rule.dstAddr} (${rule.comment})")
        return null
    }

    fun removePortForward(serverId: String, index: Int) {
        val srv = store.snapshot().servers.firstOrNull { it.id == serverId } ?: return
        if (index !in srv.portForwards.indices) return
        val removed = srv.portForwards[index]
        val next = srv.portForwards.toMutableList().apply { removeAt(index) }
        updateServerPrefs(serverId, portForwards = next)
        appendLog("已移除端口转发: ${removed.bindAddr} -> ${removed.dstAddr}")
    }

    fun refreshLeasesAsync(serverId: String) {
        scope.launch {
            val srv = store.snapshot().servers.firstOrNull { it.id == serverId } ?: return@launch
            if (!srv.isLoggedIn) return@launch
            _uiState.update { it.copy(leasesLoading = true) }
            try {
                val res = HubClient(srv.hubUrl, srv.sessionToken, srv.certFingerprint).listLeases()
                _uiState.update { it.copy(leases = res.leases, leasesLoading = false) }
            } catch (t: Throwable) {
                _uiState.update { it.copy(leasesLoading = false, errorMessage = "获取租约列表失败: ${t.message}") }
            }
        }
    }

    fun deleteLeaseAsync(serverId: String, targetDeviceId: String) {
        scope.launch {
            val srv = store.snapshot().servers.firstOrNull { it.id == serverId } ?: return@launch
            if (!srv.isLoggedIn) return@launch
            try {
                HubClient(srv.hubUrl, srv.sessionToken, srv.certFingerprint).deleteLease(targetDeviceId)
                appendLog("已释放设备租约: $targetDeviceId")
                refreshLeasesAsync(serverId)
                _uiState.update { it.copy(statusMessage = "已释放旧设备租约 $targetDeviceId") }
            } catch (t: Throwable) {
                _uiState.update { it.copy(errorMessage = "释放租约失败: ${t.message}") }
            }
        }
    }

    fun logoutAndDeleteServer(serverId: String, removeRecord: Boolean) {
        scope.launch {
            if (_uiState.value.runningServerId == serverId) {
                disconnect("退出账号")
            }
            val srv = store.snapshot().servers.firstOrNull { it.id == serverId }
            if (srv != null && srv.isLoggedIn) {
                runCatching { HubClient(srv.hubUrl, srv.sessionToken, srv.certFingerprint).logout() }
            }
            val snap = if (removeRecord) {
                store.deleteServer(serverId)
            } else {
                store.updateServer(serverId) { it.copy(sessionToken = "") }
            }
            _uiState.update {
                it.copy(
                    servers = snap.servers,
                    selectedServerId = snap.selectedServerId,
                    leases = emptyList(),
                    statusMessage = if (removeRecord) "已移除服务器" else "已退出独立账号登录",
                )
            }
        }
    }

    companion object {
        private val LOG_TIME_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm:ss")

        /**
         * Enforces TOFU pinning across re-logins to the same host:port.
         * Never silently overwrites an already-pinned certificate fingerprint.
         */
        fun resolveExpectedFingerprint(supplied: String, existingPinned: String): String {
            val cleanSupplied = HubClient.normalizeFingerprint(supplied)
            val cleanPinned = HubClient.normalizeFingerprint(existingPinned)
            if (cleanPinned.isEmpty()) return cleanSupplied
            if (cleanSupplied.isEmpty()) return cleanPinned
            if (cleanSupplied != cleanPinned) {
                throw IllegalStateException(
                    "该服务器已锁定不同的 TLS 指纹（已锁 $cleanPinned，传入 $cleanSupplied）；如服务端确已重建证书，请先移除旧服务器记录后再登录",
                )
            }
            return cleanPinned
        }

        fun parseTopologySnapshot(
            raw: String,
            fallbackHostname: String,
            runningNoTun: Boolean,
        ): TopologySnapshot {
            val root = runCatching { JSONObject(raw) }.getOrNull()
                ?: return TopologySnapshot(running = true, errorMsg = "", peers = emptyList())
            val mapObj = root.optJSONObject("map") ?: root
            val instObj = mapObj.optJSONObject(TomlRenderer.MAIN_INSTANCE_NAME)
                ?: mapObj.keys().asSequence().firstOrNull()?.let { mapObj.optJSONObject(it) }
                ?: return TopologySnapshot(running = true, errorMsg = "", peers = emptyList())

            val running = instObj.optBoolean("running", true)
            val errorMsg = instObj.optString("error_msg", "").trim()
            val out = mutableListOf<TopoPeer>()

            val myInfo = instObj.optJSONObject("my_node_info")
            if (myInfo != null) {
                val myIp = formatProtoIpv4(myInfo.opt("virtual_ipv4"))
                out.add(
                    TopoPeer(
                        hostname = myInfo.optString("hostname", fallbackHostname),
                        ipv4 = myIp,
                        cost = 0,
                        latencyMs = 0.0,
                        protocol = if (runningNoTun) "No-TUN" else "Local TUN",
                        natType = myInfo.optJSONObject("stun_info")?.optString("udp_nat_type").orEmpty(),
                        isSelf = true,
                    ),
                )
            }

            val connByPeerId = mutableMapOf<Long, Pair<Double?, String>>()
            val peersArr = instObj.optJSONArray("peers") ?: JSONArray()
            for (i in 0 until peersArr.length()) {
                val p = peersArr.optJSONObject(i) ?: continue
                val pid = p.optLong("peer_id", -1L)
                if (pid < 0) continue
                val conns = p.optJSONArray("conns") ?: JSONArray()
                var bestLat: Double? = null
                var bestProto = ""
                for (j in 0 until conns.length()) {
                    val c = conns.optJSONObject(j) ?: continue
                    val stats = c.optJSONObject("stats")
                    val latUs = stats?.optDouble("latency_us", -1.0) ?: -1.0
                    val latMs = if (latUs >= 0) latUs / 1000.0 else null
                    val proto = c.optJSONObject("tunnel")?.optString("tunnel_type").orEmpty()
                    if (bestLat == null || (latMs != null && latMs < bestLat)) {
                        bestLat = latMs
                        if (proto.isNotBlank()) bestProto = proto
                    }
                }
                connByPeerId[pid] = bestLat to bestProto
            }

            val routesArr = instObj.optJSONArray("routes") ?: JSONArray()
            for (i in 0 until routesArr.length()) {
                val r = routesArr.optJSONObject(i) ?: continue
                val pid = r.optLong("peer_id", -1L)
                val ip = formatProtoIpv4(r.opt("ipv4_addr"))
                val hostname = r.optString("hostname", "peer-$pid")
                val cost = r.optInt("cost", 2)
                val natType = r.optJSONObject("stun_info")?.optString("udp_nat_type").orEmpty()
                val (latMs, proto) = connByPeerId[pid] ?: (null to "")
                val routeLat = r.optDouble("path_latency", -1.0).takeIf { it >= 0 }
                out.add(
                    TopoPeer(
                        hostname = hostname,
                        ipv4 = ip,
                        cost = cost,
                        latencyMs = latMs ?: routeLat,
                        protocol = proto.ifBlank { if (cost == 1) "P2P" else "Relay" },
                        natType = natType,
                        isSelf = false,
                    ),
                )
            }
            return TopologySnapshot(running = running, errorMsg = errorMsg, peers = out)
        }

        private fun formatProtoIpv4(raw: Any?): String {
            if (raw == null) return ""
            if (raw is String) return raw
            if (raw is JSONObject) {
                val addrObj = raw.optJSONObject("address") ?: raw
                val addrInt = addrObj.optLong("addr", -1L)
                if (addrInt > 0) {
                    val ip = "${(addrInt ushr 24) and 0xFF}.${(addrInt ushr 16) and 0xFF}.${(addrInt ushr 8) and 0xFF}.${addrInt and 0xFF}"
                    val netLen = raw.optInt("network_length", 0)
                    return if (netLen in 1..32) "$ip/$netLen" else ip
                }
            }
            return ""
        }
    }
}
