package com.wgq.easytier

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import com.wgq.easytier.ui.MainScreen
import com.wgq.easytier.ui.theme.WorkbenchTheme

class MainActivity : ComponentActivity() {
    private var pendingConnectServerId: String? = null

    private val vpnConsentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val sid = pendingConnectServerId
        pendingConnectServerId = null
        if (result.resultCode == RESULT_OK && !sid.isNullOrBlank()) {
            EtdeckApp.from(this).controller.connectAsync(sid)
        } else if (!sid.isNullOrBlank()) {
            EtdeckApp.from(this).controller.appendLog("用户取消了系统 VPN 权限授权（如需免 VPN 接入可切换至 No-TUN 模式）")
        }
    }

    private val notificationPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* optional notification permission on Android 13+ */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        requestNotificationPermissionIfNeeded()
        handleConnectIntent(intent)

        val controller = EtdeckApp.from(this).controller
        setContent {
            WorkbenchTheme {
                MainScreen(
                    controller = controller,
                    onRequestConnect = { serverId -> startOrRequestVpnPermission(serverId) },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleConnectIntent(intent)
    }

    private fun handleConnectIntent(intent: Intent?) {
        val data = intent?.dataString ?: return
        EtdeckApp.from(this).controller.setPendingConnectUri(data)
    }

    private fun startOrRequestVpnPermission(serverId: String) {
        val controller = EtdeckApp.from(this).controller
        if (!controller.needsVpnPermission(serverId)) {
            controller.connectAsync(serverId)
            return
        }
        val prep = VpnService.prepare(this)
        if (prep != null) {
            pendingConnectServerId = serverId
            vpnConsentLauncher.launch(prep)
        } else {
            controller.connectAsync(serverId)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }
}
