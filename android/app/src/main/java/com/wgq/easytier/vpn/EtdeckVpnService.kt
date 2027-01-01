package com.wgq.easytier.vpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.OsConstants
import androidx.core.app.NotificationCompat
import com.easytier.jni.EasyTierJNI
import com.wgq.easytier.EtdeckApp
import com.wgq.easytier.MainActivity
import com.wgq.easytier.R
import com.wgq.easytier.core.TomlRenderer
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import java.net.InetAddress
import java.util.concurrent.atomic.AtomicLong

/**
 * Production Android VpnService for EasyTier TUN mode.
 *
 * Key invariants verified against EasyTier v2.7.2 `virtual_nic.rs` & `TauriVpnService.kt`:
 * - `setBlocking(false)` + `setMtu(1300)` + `allowFamily(AF_INET6)` + `setMetered(false)`.
 * - Routes ONLY the shared intranet CIDR and server-advertised proxy CIDRs (never hijacks internet traffic).
 * - Disallows own package to prevent routing loops for EasyTier UDP/TCP sockets.
 * - Close order invariant: EasyTier stops the instance (`deleteNetworkInstance`) BEFORE `vpnInterface.close()`.
 * - Monotonic `generation` guards against stale `ACTION_STOP_TUN` / `onDestroy` tearing down a newly started TUN.
 */
class EtdeckVpnService : VpnService() {

    private var vpnInterface: ParcelFileDescriptor? = null
    private var establishedGeneration: Long = 0L

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action.orEmpty()
        if (action == ACTION_DISCONNECT_FROM_NOTIFICATION) {
            EtdeckApp.from(this).controller.disconnectAsync("通知栏断开")
            return START_NOT_STICKY
        }
        if (action == ACTION_STOP_TUN) {
            val stopGen = intent?.getLongExtra(EXTRA_GENERATION, 0L) ?: 0L
            val latestGen = generationCounter.get()
            if (stopGen == 0L || stopGen >= latestGen) {
                closeInterfaceQuietly()
                stopForegroundCompat()
                stopSelf()
            }
            completeStopWaiter(stopGen)
            return START_NOT_STICKY
        }

        val reqGen = intent?.getLongExtra(EXTRA_GENERATION, 0L) ?: 0L
        val ipv4 = intent?.getStringExtra(EXTRA_IPV4).orEmpty().trim()
        val routes = intent?.getStringArrayListExtra(EXTRA_ROUTES) ?: arrayListOf()
        val disallowed = intent?.getStringArrayListExtra(EXTRA_DISALLOWED_APPS) ?: arrayListOf()
        val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "ETDeck 内网已连接" }
        val subtitle = intent?.getStringExtra(EXTRA_SUBTITLE).orEmpty().ifBlank { ipv4 }

        if (ipv4.isEmpty()) {
            completeStartException(reqGen, IllegalArgumentException("缺少固定虚拟 IPv4 参数"))
            stopSelf(startId)
            return START_NOT_STICKY
        }

        // Ignore stale start intents superseded by a newer connect/stop generation
        if (reqGen > 0L && reqGen < generationCounter.get()) {
            completeStartException(reqGen, IllegalStateException("旧的 VPN 启动请求已被新操作取消"))
            return START_NOT_STICKY
        }

        try {
            startForegroundCompat(buildNotification(title, subtitle))
            closeInterfaceQuietly()
            val pfd = establishTun(ipv4, routes, disallowed)
            vpnInterface = pfd
            establishedGeneration = reqGen
            completeStartSuccess(reqGen, pfd.fd)
            EtdeckTileService.requestUpdate(this)
        } catch (t: Throwable) {
            completeStartException(reqGen, t)
            closeInterfaceQuietly()
            stopForegroundCompat()
            stopSelf(startId)
            return START_NOT_STICKY
        }

        return START_STICKY
    }

    override fun onRevoke() {
        // System revoked VPN (e.g., user enabled another VPN app).
        // CRITICAL: Detach & stop EasyTier Rust TUN tasks BEFORE closing `vpnInterface` fd!
        runBlocking(Dispatchers.IO) {
            withTimeoutOrNull(1_500L) {
                runCatching {
                    EasyTierJNI.ensureLoaded()
                    runCatching { EasyTierJNI.setTunFd(TomlRenderer.MAIN_INSTANCE_NAME, 0) }
                    EasyTierJNI.deleteNetworkInstance(TomlRenderer.MAIN_INSTANCE_NAME)
                }
            }
        }
        closeInterfaceQuietly()
        stopForegroundCompat()
        EtdeckApp.from(this).controller.onSystemVpnRevoked()
        EtdeckTileService.requestUpdate(this)
        super.onRevoke()
    }

    override fun onDestroy() {
        if (activeInstance === this) activeInstance = null
        closeInterfaceQuietly()
        stopForegroundCompat()
        completeStopWaiter(establishedGeneration)
        EtdeckTileService.requestUpdate(this)
        super.onDestroy()
    }

    fun closeInterfaceQuietly() {
        val old = vpnInterface
        vpnInterface = null
        runCatching { old?.close() }
    }

    private fun establishTun(
        ipv4Cidr: String,
        routeCidrs: List<String>,
        extraDisallowedApps: List<String>,
    ): ParcelFileDescriptor {
        val (ip, prefix) = parseCidr(ipv4Cidr, defaultPrefix = 24)
        val builder = Builder()
            .setSession("ETDeck EasyTier")
            .setBlocking(false)
            .setMtu(1300)
            .addAddress(ip, prefix)
            .allowFamily(OsConstants.AF_INET6)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            builder.setMetered(false)
        }

        // Route the intranet subnet itself plus any advertised proxy CIDRs
        val effectiveRoutes = linkedSetOf<String>()
        effectiveRoutes.add(networkAddressCidr(ip, prefix))
        routeCidrs.forEach { raw ->
            val clean = raw.trim()
            if (clean.isNotEmpty()) effectiveRoutes.add(clean)
        }
        for (route in effectiveRoutes) {
            runCatching {
                val (rIp, rPrefix) = parseCidr(route, defaultPrefix = 24)
                builder.addRoute(networkAddressOf(rIp, rPrefix), rPrefix)
            }
        }

        // Always disallow our own app so EasyTier UDP/TCP sockets bypass TUN (no loop)
        val disallowedSet = linkedSetOf(packageName)
        extraDisallowedApps.forEach { pkg ->
            if (pkg.isNotBlank()) disallowedSet.add(pkg.trim())
        }
        for (pkg in disallowedSet) {
            runCatching { builder.addDisallowedApplication(pkg) }
        }

        return builder.establish() ?: throw IllegalStateException("系统未能创建 VPN TUN 接口，请先授予 VPN 权限")
    }

    private fun buildNotification(title: String, subtitle: String): Notification {
        ensureChannel()
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, EtdeckVpnService::class.java).apply {
                action = ACTION_DISCONNECT_FROM_NOTIFICATION
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_vpn_tile)
            .setContentTitle(title)
            .setContentText(subtitle)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openIntent)
            .addAction(0, "断开内网", stopIntent)
            .build()
    }

    private fun ensureChannel() {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "ETDeck 内网隧道", NotificationManager.IMPORTANCE_LOW),
            )
        }
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun stopForegroundCompat() {
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
    }

    companion object {
        private const val CHANNEL_ID = "etdeck_vpn_channel"
        private const val NOTIFICATION_ID = 18511
        private const val ACTION_START_TUN = "com.wgq.easytier.action.START_TUN"
        private const val ACTION_STOP_TUN = "com.wgq.easytier.action.STOP_TUN"
        private const val ACTION_DISCONNECT_FROM_NOTIFICATION = "com.wgq.easytier.action.DISCONNECT"
        private const val EXTRA_GENERATION = "extra_generation"
        private const val EXTRA_IPV4 = "extra_ipv4"
        private const val EXTRA_ROUTES = "extra_routes"
        private const val EXTRA_DISALLOWED_APPS = "extra_disallowed_apps"
        private const val EXTRA_TITLE = "extra_title"
        private const val EXTRA_SUBTITLE = "extra_subtitle"
        private const val START_TIMEOUT_MS = 10_000L
        private const val STOP_TIMEOUT_MS = 2_500L

        private val generationCounter = AtomicLong(0L)
        private val stateLock = Any()

        @Volatile
        private var activeInstance: EtdeckVpnService? = null

        private var pendingStartGen: Long = 0L
        private var pendingStartResult: CompletableDeferred<Int>? = null
        private var pendingStopGen: Long = 0L
        private var pendingStopResult: CompletableDeferred<Unit>? = null

        private fun completeStartSuccess(gen: Long, fd: Int) {
            val d = synchronized(stateLock) {
                if (pendingStartGen == gen || gen == 0L) {
                    val out = pendingStartResult
                    pendingStartResult = null
                    out
                } else {
                    null
                }
            }
            d?.complete(fd)
        }

        private fun completeStartException(gen: Long, t: Throwable) {
            val d = synchronized(stateLock) {
                if (pendingStartGen == gen || gen == 0L) {
                    val out = pendingStartResult
                    pendingStartResult = null
                    out
                } else {
                    null
                }
            }
            d?.completeExceptionally(t)
        }

        private fun completeStopWaiter(gen: Long) {
            val d = synchronized(stateLock) {
                if (pendingStopResult != null && (gen == 0L || gen >= pendingStopGen)) {
                    val out = pendingStopResult
                    pendingStopResult = null
                    out
                } else {
                    null
                }
            }
            d?.complete(Unit)
        }

        suspend fun startAndEstablish(
            context: Context,
            ipv4: String,
            routes: List<String>,
            disallowedApps: List<String>,
            title: String,
            subtitle: String,
        ): Int {
            val gen = generationCounter.incrementAndGet()
            val deferred = CompletableDeferred<Int>()
            synchronized(stateLock) {
                pendingStartResult?.cancel()
                pendingStartGen = gen
                pendingStartResult = deferred
            }
            val intent = Intent(context, EtdeckVpnService::class.java).apply {
                action = ACTION_START_TUN
                putExtra(EXTRA_GENERATION, gen)
                putExtra(EXTRA_IPV4, ipv4)
                putStringArrayListExtra(EXTRA_ROUTES, ArrayList(routes))
                putStringArrayListExtra(EXTRA_DISALLOWED_APPS, ArrayList(disallowedApps))
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_SUBTITLE, subtitle)
            }
            try {
                context.startForegroundService(intent)
                return withTimeout(START_TIMEOUT_MS) { deferred.await() }
            } catch (t: Throwable) {
                synchronized(stateLock) {
                    if (pendingStartGen == gen && pendingStartResult === deferred) {
                        pendingStartResult = null
                    }
                }
                if (t is kotlinx.coroutines.TimeoutCancellationException) {
                    throw IllegalStateException("等待 Android VPN 服务启动超时，请确认已授予 VPN 与通知权限")
                }
                throw t
            }
        }

        suspend fun closeTunAndStopAndWait(context: Context) {
            val gen = generationCounter.incrementAndGet()
            val hadInstance = activeInstance != null
            activeInstance?.closeInterfaceQuietly()
            if (!hadInstance) {
                runCatching { context.stopService(Intent(context, EtdeckVpnService::class.java)) }
                return
            }
            val stopDeferred = CompletableDeferred<Unit>()
            synchronized(stateLock) {
                pendingStopResult?.complete(Unit)
                pendingStopGen = gen
                pendingStopResult = stopDeferred
            }
            val sent = runCatching {
                context.startService(Intent(context, EtdeckVpnService::class.java).apply {
                    action = ACTION_STOP_TUN
                    putExtra(EXTRA_GENERATION, gen)
                })
                true
            }.getOrDefault(false)
            if (sent) {
                withTimeoutOrNull(STOP_TIMEOUT_MS) { stopDeferred.await() }
            }
            runCatching { context.stopService(Intent(context, EtdeckVpnService::class.java)) }
            synchronized(stateLock) {
                if (pendingStopResult === stopDeferred) pendingStopResult = null
            }
        }

        private fun parseCidr(raw: String, defaultPrefix: Int): Pair<String, Int> {
            val s = raw.trim()
            return if (s.contains("/")) {
                val parts = s.split("/", limit = 2)
                val prefix = parts[1].trim().toIntOrNull()?.coerceIn(0, 32) ?: defaultPrefix
                parts[0].trim() to prefix
            } else {
                s to defaultPrefix
            }
        }

        private fun networkAddressOf(ip: String, prefix: Int): String {
            val addr = InetAddress.getByName(ip).address
            if (addr.size != 4) return ip
            var v = ((addr[0].toInt() and 0xFF) shl 24) or
                ((addr[1].toInt() and 0xFF) shl 16) or
                ((addr[2].toInt() and 0xFF) shl 8) or
                (addr[3].toInt() and 0xFF)
            val mask = if (prefix == 0) 0 else (-1 shl (32 - prefix))
            v = v and mask
            val out = byteArrayOf(
                ((v ushr 24) and 0xFF).toByte(),
                ((v ushr 16) and 0xFF).toByte(),
                ((v ushr 8) and 0xFF).toByte(),
                (v and 0xFF).toByte(),
            )
            return InetAddress.getByAddress(out).hostAddress ?: ip
        }

        private fun networkAddressCidr(ip: String, prefix: Int): String {
            return "${networkAddressOf(ip, prefix)}/$prefix"
        }
    }
}
