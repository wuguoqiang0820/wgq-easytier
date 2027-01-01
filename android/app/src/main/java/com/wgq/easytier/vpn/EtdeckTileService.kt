package com.wgq.easytier.vpn

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.wgq.easytier.EtdeckApp
import com.wgq.easytier.MainActivity
import com.wgq.easytier.model.TunnelState

class EtdeckTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        val controller = EtdeckApp.from(this).controller
        val ui = controller.uiState.value
        if (ui.tunnelState == TunnelState.RUNNING || ui.tunnelState == TunnelState.CONNECTING) {
            controller.disconnectAsync("快捷磁贴断开")
            refreshTile()
            return
        }
        val active = ui.selectedServer
        if (active == null || !active.isLoggedIn) {
            openMainActivity()
            return
        }
        if (!active.localNoTun && VpnService.prepare(this) != null) {
            openMainActivity()
            return
        }
        controller.connectAsync(active.id)
        refreshTile()
    }

    private fun openMainActivity() {
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val pi = android.app.PendingIntent.getActivity(
                this,
                3,
                intent,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE,
            )
            startActivityAndCollapse(pi)
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        val ui = EtdeckApp.from(this).controller.uiState.value
        tile.state = when (ui.tunnelState) {
            TunnelState.RUNNING -> Tile.STATE_ACTIVE
            TunnelState.CONNECTING -> Tile.STATE_ACTIVE
            else -> if (ui.selectedServer?.isLoggedIn == true) Tile.STATE_INACTIVE else Tile.STATE_UNAVAILABLE
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.subtitle = when (ui.tunnelState) {
                TunnelState.RUNNING -> ui.activeProfile?.assignedIpv4?.substringBefore("/") ?: "已连接"
                TunnelState.CONNECTING -> "连接中"
                else -> "未连接"
            }
        }
        tile.updateTile()
    }

    companion object {
        fun requestUpdate(context: Context) {
            runCatching {
                requestListeningState(context, ComponentName(context, EtdeckTileService::class.java))
            }
        }
    }
}
