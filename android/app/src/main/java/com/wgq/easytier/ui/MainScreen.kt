package com.wgq.easytier.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wgq.easytier.core.MeshController
import com.wgq.easytier.core.MeshUiState
import com.wgq.easytier.core.TomlRenderer
import com.wgq.easytier.model.PortForwardRule
import com.wgq.easytier.model.ServerAccount
import com.wgq.easytier.model.TunnelState
import com.wgq.easytier.net.HubClient
import com.wgq.easytier.ui.theme.LocalWorkbenchPalette
import kotlinx.coroutines.launch

private enum class MainTab(val title: String) {
    MESH("共享内网"),
    FORWARDS("端口转发"),
    SETTINGS("接入与租约"),
    LOGS("运行日志"),
}

@Composable
fun MainScreen(
    controller: MeshController,
    onRequestConnect: (String) -> Unit,
) {
    val palette = LocalWorkbenchPalette.current
    val ui by controller.uiState.collectAsState()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var currentTab by remember { mutableStateOf(MainTab.MESH) }
    var showLoginDialog by remember { mutableStateOf(false) }

    // Open login dialog automatically when a deep link (`etdeck://connect?...`) arrives
    LaunchedEffect(ui.pendingConnectUri) {
        if (ui.pendingConnectUri != null) {
            showLoginDialog = true
        }
    }

    LaunchedEffect(currentTab, ui.selectedServerId) {
        val srv = ui.selectedServer
        if (currentTab == MainTab.SETTINGS && srv != null && srv.isLoggedIn) {
            controller.refreshLeasesAsync(srv.id)
        }
    }

    Scaffold(
        containerColor = palette.bg,
        topBar = {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(palette.surface1)
                    .statusBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = "ETDeck 内网",
                            color = palette.text1,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        BadgePill(
                            text = "独立账号",
                            bg = palette.brandSoft,
                            fg = palette.brand,
                        )
                    }
                    Text(
                        text = "EasyTier v2.7.2 · P2P / TUN / No-TUN 端口转发",
                        color = palette.text2,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Spacer(Modifier.width(8.dp))
                Button(
                    onClick = { showLoginDialog = true },
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    shape = RoundedCornerShape(8.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = palette.brand),
                ) {
                    Text("+ 独立登录", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        },
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Operational 4-Card Hero Strip (2x2 on mobile)
            item {
                HeroOverviewGrid(ui = ui)
            }

            // Notice / Error Banner
            if (ui.errorMessage.isNotBlank() || ui.statusMessage.isNotBlank()) {
                item {
                    val isErr = ui.errorMessage.isNotBlank()
                    val msg = if (isErr) ui.errorMessage else ui.statusMessage
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (isErr) palette.errSoft else palette.okSoft,
                        border = BorderStroke(1.dp, if (isErr) palette.err else palette.ok),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { controller.clearNotice() },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = msg,
                                color = if (isErr) palette.err else palette.text1,
                                fontSize = 12.5.sp,
                                modifier = Modifier.weight(1f),
                            )
                            Text("关闭", color = palette.text2, fontSize = 11.5.sp)
                        }
                    }
                }
            }

            // Segmented Pill Navigation
            item {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(palette.surface2)
                        .border(1.dp, palette.border1, RoundedCornerShape(10.dp))
                        .padding(3.dp)
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    MainTab.entries.forEach { tab ->
                        val active = currentTab == tab
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(7.dp))
                                .background(if (active) palette.surface1 else Color.Transparent)
                                .clickable { currentTab = tab }
                                .padding(horizontal = 12.dp, vertical = 7.dp),
                        ) {
                            Text(
                                text = tab.title,
                                color = if (active) palette.text1 else palette.text2,
                                fontSize = 12.5.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            )
                        }
                    }
                }
            }

            // Tab Body
            item {
                when (currentTab) {
                    MainTab.MESH -> MeshTabContent(
                        ui = ui,
                        controller = controller,
                        onOpenLogin = { showLoginDialog = true },
                        onRequestConnect = onRequestConnect,
                        onCopy = { text, label -> copyText(context, text, label) },
                    )
                    MainTab.FORWARDS -> ForwardsTabContent(
                        ui = ui,
                        controller = controller,
                        onCopy = { text, label -> copyText(context, text, label) },
                    )
                    MainTab.SETTINGS -> SettingsTabContent(
                        ui = ui,
                        controller = controller,
                        onCopy = { text, label -> copyText(context, text, label) },
                    )
                    MainTab.LOGS -> LogsTabContent(
                        ui = ui,
                        onCopyLogs = {
                            copyText(context, ui.logs.joinToString("\n"), "运行日志")
                        },
                    )
                }
            }
        }
    }

    if (showLoginDialog) {
        LoginServerDialog(
            initialUri = ui.pendingConnectUri,
            busy = ui.busy,
            onDismiss = {
                showLoginDialog = false
                controller.consumePendingConnectUri()
            },
            onSubmit = { endpoint, user, pass, name, fp ->
                scope.launch {
                    val res = controller.loginServer(endpoint, user, pass, name, fp)
                    if (res.isSuccess) {
                        showLoginDialog = false
                        controller.consumePendingConnectUri()
                    }
                }
            },
        )
    }
}

@Composable
private fun HeroOverviewGrid(ui: MeshUiState) {
    val palette = LocalWorkbenchPalette.current
    val running = ui.tunnelState == TunnelState.RUNNING
    val connecting = ui.tunnelState == TunnelState.CONNECTING
    val activeSrv = ui.selectedServer
    val vipText = (ui.activeProfile?.assignedIpv4 ?: activeSrv?.assignedIpv4)
        ?.substringBefore("/")
        ?.ifBlank { "DHCP" } ?: "未分配"

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
            HeroCard(
                modifier = Modifier.weight(1f),
                label = "共享内网隧道",
                value = when {
                    running -> "在线"
                    connecting -> "连接中"
                    else -> "未连接"
                },
                sub = activeSrv?.networkName?.ifBlank { activeSrv.host } ?: "请先登录服务器",
                dotColor = when {
                    running -> palette.ok
                    connecting -> palette.warn
                    else -> palette.text3
                },
            )
            HeroCard(
                modifier = Modifier.weight(1f),
                label = "固定虚拟 IP",
                value = vipText,
                sub = ui.deviceId,
                mono = true,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
            HeroCard(
                modifier = Modifier.weight(1f),
                label = "接入模式",
                value = if (activeSrv?.localNoTun == true) "No-TUN" else "TUN 全网",
                sub = if (activeSrv?.localNoTun == true) "不占系统 VPN 槽位" else "路由内网 CIDR",
            )
            HeroCard(
                modifier = Modifier.weight(1f),
                label = "内网节点拓扑",
                value = "${ui.peers.size} 节点",
                sub = "P2P 直连 ${ui.directP2pCount} · 转发 ${activeSrv?.portForwards?.size ?: 0}",
                mono = true,
            )
        }
    }
}

@Composable
private fun HeroCard(
    modifier: Modifier,
    label: String,
    value: String,
    sub: String,
    dotColor: Color? = null,
    mono: Boolean = false,
) {
    val palette = LocalWorkbenchPalette.current
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(10.dp),
        color = palette.surface1,
        border = BorderStroke(1.dp, palette.border1),
    ) {
        Column(modifier = Modifier.padding(11.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(label, color = palette.text2, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                if (dotColor != null) {
                    Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(dotColor))
                }
            }
            Text(
                text = value,
                color = palette.text1,
                fontSize = 16.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = sub,
                color = palette.text3,
                fontSize = 11.sp,
                fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun MeshTabContent(
    ui: MeshUiState,
    controller: MeshController,
    onOpenLogin: () -> Unit,
    onRequestConnect: (String) -> Unit,
    onCopy: (String, String) -> Unit,
) {
    val palette = LocalWorkbenchPalette.current
    val active = ui.selectedServer

    if (active == null) {
        WbCard {
            Column(
                modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("尚未登录远程 EasyTier 服务器", color = palette.text1, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                Text(
                    "支持输入服务器地址 + 独立账号密码，或直接粘贴电脑端「客户端下载」页生成的 etdeck://connect 配置码（不含密码）。",
                    color = palette.text2,
                    fontSize = 12.sp,
                )
                Button(
                    onClick = onOpenLogin,
                    colors = ButtonDefaults.buttonColors(containerColor = palette.brand),
                    shape = RoundedCornerShape(8.dp),
                ) {
                    Text("+ 独立账号登录服务器")
                }
            }
        }
        return
    }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        // Server switcher pills
        if (ui.servers.size > 1) {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ui.servers.forEach { srv ->
                    val selected = srv.id == active.id
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = if (selected) palette.brandSoft else palette.surface1,
                        border = BorderStroke(1.dp, if (selected) palette.brand else palette.border1),
                        modifier = Modifier.clickable { controller.selectServer(srv.id) },
                    ) {
                        Text(
                            text = "${srv.name.ifBlank { srv.host }} (${srv.username})",
                            color = if (selected) palette.brand else palette.text2,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                }
            }
        }

        // Active server control card
        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Box(
                                modifier = Modifier
                                    .size(8.dp)
                                    .clip(CircleShape)
                                    .background(if (ui.isSelectedRunning) palette.ok else palette.text3),
                            )
                            Text(
                                text = active.name.ifBlank { active.host },
                                color = palette.text1,
                                fontWeight = FontWeight.Bold,
                                fontSize = 15.sp,
                            )
                            BadgePill(
                                text = if (active.role == "admin") "管理员" else "成员",
                                bg = if (active.role == "admin") palette.warnSoft else palette.brandSoft,
                                fg = if (active.role == "admin") palette.warn else palette.brand,
                            )
                        }
                        Text(
                            text = "${active.username} @ ${active.host}:${active.hubPort}",
                            color = palette.text2,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    BadgePill(
                        text = if (active.localNoTun) "No-TUN" else "TUN",
                        bg = palette.surface2,
                        fg = palette.text2,
                    )
                }

                if (active.certFingerprint.isNotBlank()) {
                    Text(
                        text = "TLS TOFU: ${active.certFingerprint}",
                        color = palette.text3,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    if (ui.isSelectedRunning) {
                        OutlinedButton(
                            onClick = { controller.disconnectAsync("用户点击断开") },
                            enabled = !ui.busy,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(8.dp),
                            border = BorderStroke(1.dp, palette.err),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = palette.err),
                        ) {
                            Text("断开共享内网", fontWeight = FontWeight.SemiBold)
                        }
                        OutlinedButton(
                            onClick = { controller.refreshTopologyOnce() },
                            shape = RoundedCornerShape(8.dp),
                        ) {
                            Text("刷新拓扑")
                        }
                    } else {
                        Button(
                            onClick = { onRequestConnect(active.id) },
                            enabled = !ui.busy && active.isLoggedIn,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(8.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = palette.brand),
                        ) {
                            Text(
                                text = if (ui.tunnelState == TunnelState.CONNECTING) "正在加入内网…" else "加入共享内网",
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
        }

        // Live topology peers card
        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("实时内网节点拓扑", color = palette.text1, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                    Text("${ui.peers.size} 台设备", color = palette.text2, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                }

                if (ui.peers.isEmpty()) {
                    Text(
                        text = if (ui.isSelectedRunning) "正在与远端节点建立 P2P 隧道与同步路由表…" else "点击上方「加入共享内网」后实时展示全网节点、延迟与直连状态。",
                        color = palette.text2,
                        fontSize = 12.sp,
                    )
                } else {
                    ui.peers.forEachIndexed { idx, peer ->
                        if (idx > 0) HorizontalDivider(color = palette.border1)
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(peer.hostname.ifBlank { "未命名节点" }, color = palette.text1, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                                    val (badgeText, bBg, bFg) = when {
                                        peer.isSelf -> Triple("本机", palette.brandSoft, palette.brand)
                                        peer.isDirectP2p -> Triple("P2P 直连", palette.okSoft, palette.ok)
                                        else -> Triple("中继 (${peer.cost} 跳)", palette.warnSoft, palette.warn)
                                    }
                                    BadgePill(text = badgeText, bg = bBg, fg = bFg)
                                }
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    val ipDisplay = peer.bareIpv4.ifBlank { "-" }
                                    Text(
                                        text = ipDisplay,
                                        color = palette.brand,
                                        fontSize = 12.sp,
                                        fontFamily = FontFamily.Monospace,
                                        modifier = Modifier.clickable {
                                            if (ipDisplay != "-") onCopy(ipDisplay, "虚拟 IP")
                                        },
                                    )
                                    val latText = peer.latencyMs?.let { "%.1f ms".format(it) } ?: "-"
                                    Text(
                                        text = "${peer.protocol} · $latText",
                                        color = palette.text2,
                                        fontSize = 11.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                }
                            }
                            if (!peer.isSelf && peer.bareIpv4.isNotBlank()) {
                                OutlinedButton(
                                    onClick = {
                                        val rule = TomlRenderer.rustDeskPreset(peer.bareIpv4)
                                        val err = controller.addPortForward(active.id, rule)
                                        if (err != null) {
                                            controller.reportError(err)
                                        }
                                    },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                                    shape = RoundedCornerShape(7.dp),
                                ) {
                                    Text("+ 22118 远控", fontSize = 11.5.sp)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ForwardsTabContent(
    ui: MeshUiState,
    controller: MeshController,
    onCopy: (String, String) -> Unit,
) {
    val palette = LocalWorkbenchPalette.current
    val active = ui.selectedServer
    if (active == null) {
        WbCard {
            Text("请先登录一台 EasyTier 服务器以管理本机端口转发与 SOCKS5。", color = palette.text2, fontSize = 12.5.sp)
        }
        return
    }

    var proto by remember(active.id) { mutableStateOf("tcp") }
    var bindAddr by remember(active.id) { mutableStateOf("127.0.0.1:22118") }
    var dstAddr by remember(active.id) { mutableStateOf("") }
    var comment by remember(active.id) { mutableStateOf("RemoteOps / RustDesk 直连") }
    var formError by remember(active.id) { mutableStateOf("") }
    var socks5Error by remember(active.id) { mutableStateOf("") }
    var socks5Input by remember(active.id, active.localSocks5Proxy) { mutableStateOf(active.localSocks5Proxy) }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("手机端口转发（联动 RemoteOps 22118）", color = palette.text1, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                    BadgePill(
                        text = "${active.portForwards.size} 条规则",
                        bg = palette.brandSoft,
                        fg = palette.brand,
                    )
                }
                Text(
                    "开启 No-TUN 模式后不占用 Android 系统 VPN 槽位（可与其他代理 VPN 共存），并将远程电脑 21118 映射到本机 127.0.0.1:22118，供手机版远程桌面加密直连。",
                    color = palette.text2,
                    fontSize = 12.sp,
                )

                if (active.portForwards.isEmpty()) {
                    Text("暂无端口转发规则。可在「共享内网」节点列表点击「+ 22118 远控」或在下方手动添加。", color = palette.text3, fontSize = 12.sp)
                } else {
                    active.portForwards.forEachIndexed { index, rule ->
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = palette.bg,
                            border = BorderStroke(1.dp, palette.border1),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier.padding(10.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                        BadgePill(rule.proto.uppercase(), palette.surface2, palette.text1)
                                        if (rule.comment.isNotBlank()) {
                                            Text(rule.comment, color = palette.text1, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                    Text(
                                        text = "${rule.bindAddr}  →  ${rule.dstAddr}",
                                        color = palette.brand,
                                        fontSize = 12.sp,
                                        fontFamily = FontFamily.Monospace,
                                        modifier = Modifier.clickable { onCopy(rule.bindAddr, "本地监听地址") },
                                    )
                                }
                                TextButton(onClick = { controller.removePortForward(active.id, index) }) {
                                    Text("删除", color = palette.err, fontSize = 12.sp)
                                }
                            }
                        }
                    }
                }
            }
        }

        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("新增端口转发规则", color = palette.text1, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("tcp", "udp").forEach { p ->
                        val sel = proto == p
                        OutlinedButton(
                            onClick = { proto = p },
                            shape = RoundedCornerShape(7.dp),
                            border = BorderStroke(1.dp, if (sel) palette.brand else palette.border2),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                        ) {
                            Text(p.uppercase(), color = if (sel) palette.brand else palette.text2, fontSize = 12.sp)
                        }
                    }
                    OutlinedButton(
                        onClick = {
                            val firstPeer = ui.peers.firstOrNull { !it.isSelf && it.bareIpv4.isNotBlank() }?.bareIpv4 ?: "10.144.0.10"
                            proto = "tcp"
                            bindAddr = "127.0.0.1:22118"
                            dstAddr = "$firstPeer:21118"
                            comment = "RemoteOps / RustDesk 直连"
                        },
                        shape = RoundedCornerShape(7.dp),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Text("填入 22118 远控预设", fontSize = 12.sp)
                    }
                }
                OutlinedTextField(
                    value = bindAddr,
                    onValueChange = { bindAddr = it },
                    label = { Text("本机监听地址 (host:port)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = dstAddr,
                    onValueChange = { dstAddr = it },
                    label = { Text("目标内网服务 (虚拟IP:端口)") },
                    placeholder = { Text("例如 10.144.0.10:21118") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = comment,
                    onValueChange = { comment = it },
                    label = { Text("用途备注（可选）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (formError.isNotBlank()) {
                    Text(formError, color = palette.err, fontSize = 12.sp)
                }
                Button(
                    onClick = {
                        val err = controller.addPortForward(
                            active.id,
                            PortForwardRule(proto = proto, bindAddr = bindAddr.trim(), dstAddr = dstAddr.trim(), comment = comment.trim()),
                        )
                        formError = err.orEmpty()
                        if (err == null) {
                            dstAddr = ""
                        }
                    },
                    shape = RoundedCornerShape(8.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = palette.brand),
                ) {
                    Text("保存转发规则")
                }
            }
        }

        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("本机 SOCKS5 代理（No-TUN 通用入口）", color = palette.text1, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                Text("留空关闭；填写如 127.0.0.1:10808 后，其他支持 SOCKS5 的应用无需系统 VPN 即可直接访问共享内网。", color = palette.text2, fontSize = 12.sp)
                OutlinedTextField(
                    value = socks5Input,
                    onValueChange = {
                        socks5Input = it
                        socks5Error = ""
                    },
                    label = { Text("SOCKS5 监听地址（可选）") },
                    placeholder = { Text("127.0.0.1:10808") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (socks5Error.isNotBlank()) {
                    Text(socks5Error, color = palette.err, fontSize = 12.sp)
                }
                Button(
                    onClick = {
                        val clean = socks5Input.trim()
                        if (clean.isNotEmpty() && !TomlRenderer.validateHostPort(clean)) {
                            socks5Error = "SOCKS5 地址无效，应为 ip:端口（如 127.0.0.1:10808）"
                        } else {
                            socks5Error = ""
                            controller.updateServerPrefs(active.id, socks5Proxy = clean)
                        }
                    },
                    shape = RoundedCornerShape(8.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = palette.brand),
                ) {
                    Text("保存 SOCKS5 设置")
                }
            }
        }
    }
}

@Composable
private fun SettingsTabContent(
    ui: MeshUiState,
    controller: MeshController,
    onCopy: (String, String) -> Unit,
) {
    val palette = LocalWorkbenchPalette.current
    val active = ui.selectedServer
    if (active == null) {
        WbCard {
            Text("请先登录一台 EasyTier 服务器以配置连接模式与查看固定 IP 租约。", color = palette.text2, fontSize = 12.5.sp)
        }
        return
    }

    var bypassAppsText by remember(active.id, active.disallowedApps) {
        mutableStateOf(active.disallowedApps.joinToString("\n"))
    }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("接入模式与传输加速", color = palette.text1, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                SettingSwitchRow(
                    title = "No-TUN 便携模式（不占系统 VPN）",
                    desc = "与手机上其他代理/梯子 VPN 共存；通过端口转发（如 22118）与 SOCKS5 访问内网，并启用前台保活通知",
                    checked = active.localNoTun,
                    onCheckedChange = { controller.updateServerPrefs(active.id, noTun = it) },
                )
                HorizontalDivider(color = palette.border1)
                SettingSwitchRow(
                    title = "启用 KCP 弱网加速",
                    desc = "移动蜂窝网络丢包率高时降低延迟抖动",
                    checked = active.enableKcpProxy,
                    onCheckedChange = { controller.updateServerPrefs(active.id, enableKcp = it) },
                )
                HorizontalDivider(color = palette.border1)
                SettingSwitchRow(
                    title = "启用 QUIC 代理加速",
                    desc = "提升多路复用传输与网络切换恢复速度",
                    checked = active.enableQuicProxy,
                    onCheckedChange = { controller.updateServerPrefs(active.id, enableQuic = it) },
                )
            }
        }

        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("TUN 分应用绕过列表（可选）", color = palette.text1, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                Text("每行填写一个 Android 应用包名（本应用已默认绕过防回环）。仅 TUN 模式生效。", color = palette.text2, fontSize = 12.sp)
                OutlinedTextField(
                    value = bypassAppsText,
                    onValueChange = { bypassAppsText = it },
                    placeholder = { Text("例如 com.example.app") },
                    minLines = 2,
                    maxLines = 4,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedButton(
                    onClick = {
                        val list = bypassAppsText.split('\n', ',').map { it.trim() }.filter { it.isNotEmpty() }.distinct()
                        controller.updateServerPrefs(active.id, disallowedApps = list)
                    },
                    shape = RoundedCornerShape(8.dp),
                ) {
                    Text("保存绕过应用列表")
                }
            }
        }

        // Fixed IP Lease Management (prevents hitting the 10-device quota on reinstall/device swap)
        WbCard {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column {
                        Text("固定虚拟 IP 租约管理", color = palette.text1, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                        Text(
                            "本机 Device ID: ${ui.deviceId} · 单账号上限 10 设备",
                            color = palette.text2,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    OutlinedButton(
                        onClick = { controller.refreshLeasesAsync(active.id) },
                        enabled = !ui.leasesLoading,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                        shape = RoundedCornerShape(7.dp),
                    ) {
                        Text(if (ui.leasesLoading) "刷新中…" else "刷新", fontSize = 12.sp)
                    }
                }

                if (ui.leases.isEmpty()) {
                    Text("暂无租约记录或尚未刷新。", color = palette.text3, fontSize = 12.sp)
                } else {
                    ui.leases.forEachIndexed { idx, lease ->
                        if (idx > 0) HorizontalDivider(color = palette.border1)
                        val isSelf = lease.deviceId == ui.deviceId
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Text(lease.hostname.ifBlank { lease.deviceId }, color = palette.text1, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                                    if (isSelf) BadgePill("本机", palette.brandSoft, palette.brand)
                                }
                                Text(
                                    text = "${lease.ipv4} · ${lease.deviceId}",
                                    color = palette.text2,
                                    fontSize = 11.5.sp,
                                    fontFamily = FontFamily.Monospace,
                                    modifier = Modifier.clickable { onCopy(lease.ipv4.substringBefore("/"), "固定 IP") },
                                )
                            }
                            if (!isSelf) {
                                TextButton(onClick = { controller.deleteLeaseAsync(active.id, lease.deviceId) }) {
                                    Text("释放", color = palette.err, fontSize = 12.sp)
                                }
                            }
                        }
                    }
                }
            }
        }

        WbCard {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                OutlinedButton(
                    onClick = { controller.logoutAndDeleteServer(active.id, removeRecord = false) },
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(8.dp),
                ) {
                    Text("退出账号")
                }
                OutlinedButton(
                    onClick = { controller.logoutAndDeleteServer(active.id, removeRecord = true) },
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(8.dp),
                    border = BorderStroke(1.dp, palette.err),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = palette.err),
                ) {
                    Text("移除服务器")
                }
            }
        }
    }
}

@Composable
private fun LogsTabContent(
    ui: MeshUiState,
    onCopyLogs: () -> Unit,
) {
    val palette = LocalWorkbenchPalette.current
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = palette.termBg,
        border = BorderStroke(1.dp, palette.border2),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(palette.termBar)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(8.dp).clip(CircleShape).background(Color(0xFFF87171)))
                    Box(Modifier.size(8.dp).clip(CircleShape).background(Color(0xFFFBBF24)))
                    Box(Modifier.size(8.dp).clip(CircleShape).background(Color(0xFF34D399)))
                    Spacer(Modifier.width(4.dp))
                    Text("etdeck-android.log", color = palette.termMuted, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                }
                Text(
                    text = "复制日志",
                    color = palette.brand,
                    fontSize = 11.5.sp,
                    modifier = Modifier.clickable { onCopyLogs() },
                )
            }
            Text(
                text = if (ui.logs.isEmpty()) "暂无运行日志。登录后加入共享内网将在此输出实时状态。" else ui.logs.joinToString("\n"),
                color = palette.termFg,
                fontSize = 11.5.sp,
                lineHeight = 17.sp,
                fontFamily = FontFamily.Monospace,
                modifier = Modifier.fillMaxWidth().padding(12.dp),
            )
        }
    }
}

@Composable
private fun LoginServerDialog(
    initialUri: com.wgq.easytier.model.ConnectUriConfig?,
    busy: Boolean,
    onDismiss: () -> Unit,
    onSubmit: (endpoint: String, username: String, password: String, name: String, fingerprint: String) -> Unit,
) {
    val palette = LocalWorkbenchPalette.current
    var connectCode by remember { mutableStateOf("") }
    var endpoint by remember(initialUri) {
        mutableStateOf(
            if (initialUri != null) "${initialUri.host}:${initialUri.port}" else "",
        )
    }
    var fingerprint by remember(initialUri) { mutableStateOf(initialUri?.fingerprint.orEmpty()) }
    var displayName by remember(initialUri) { mutableStateOf(initialUri?.name.orEmpty()) }
    var username by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var localErr by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        containerColor = palette.surface1,
        title = {
            Column {
                Text("独立账号登录远程 Hub", color = palette.text1, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                Text("首次连接自动锁定自签 TLS 指纹 (TOFU)；严禁在配置码中传递密码。", color = palette.text2, fontSize = 11.5.sp)
            }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = connectCode,
                    onValueChange = { raw ->
                        connectCode = raw
                        val parsed = HubClient.parseConnectUri(raw)
                        if (parsed != null) {
                            endpoint = "${parsed.host}:${parsed.port}"
                            fingerprint = parsed.fingerprint
                            if (parsed.name.isNotBlank()) displayName = parsed.name
                            localErr = ""
                        }
                    },
                    label = { Text("粘贴配置码（可选 etdeck://connect?...）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = endpoint,
                    onValueChange = { endpoint = it },
                    label = { Text("远程服务器地址（如 1.2.3.4:18500）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = username,
                    onValueChange = { username = it },
                    label = { Text("EasyTier 独立账号") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("账号密码") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = displayName,
                    onValueChange = { displayName = it },
                    label = { Text("服务器备注名（可选）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (fingerprint.isNotBlank()) {
                    Text(
                        text = "预锁指纹: $fingerprint",
                        color = palette.ok,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 2,
                    )
                }
                if (localErr.isNotBlank()) {
                    Text(localErr, color = palette.err, fontSize = 12.sp)
                }
            }
        },
        confirmButton = {
            Button(
                enabled = !busy,
                onClick = {
                    if (endpoint.isBlank() || username.isBlank() || password.isBlank()) {
                        localErr = "请填写服务器地址、独立账号与密码"
                        return@Button
                    }
                    localErr = ""
                    onSubmit(endpoint.trim(), username.trim(), password, displayName.trim(), fingerprint.trim())
                },
                colors = ButtonDefaults.buttonColors(containerColor = palette.brand),
            ) {
                Text(if (busy) "登录中…" else "登录")
            }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) {
                Text("取消", color = palette.text2)
            }
        },
    )
}

@Composable
private fun WbCard(content: @Composable () -> Unit) {
    val palette = LocalWorkbenchPalette.current
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = palette.surface1,
        border = BorderStroke(1.dp, palette.border1),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Box(modifier = Modifier.padding(14.dp)) {
            content()
        }
    }
}

@Composable
private fun BadgePill(text: String, bg: Color, fg: Color) {
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 2.dp),
    ) {
        Text(text = text, color = fg, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
private fun SettingSwitchRow(
    title: String,
    desc: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val palette = LocalWorkbenchPalette.current
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f).padding(end = 10.dp)) {
            Text(title, color = palette.text1, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Text(desc, color = palette.text2, fontSize = 11.5.sp)
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

private fun copyText(context: Context, text: String, label: String) {
    if (text.isBlank()) return
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
    Toast.makeText(context, "已复制 $label", Toast.LENGTH_SHORT).show()
}
