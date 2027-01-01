package com.wgq.easytier.vpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.wgq.easytier.EtdeckApp
import com.wgq.easytier.MainActivity
import com.wgq.easytier.R

/**
 * Foreground keep-alive service for No-TUN mode (port forwarding + SOCKS5),
 * allowing ETDeck to stay alive alongside another system VPN / proxy app
 * so mobile RemoteOps (`127.0.0.1:22118`) can connect reliably over EasyTier.
 */
class EtdeckKeepAliveService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action.orEmpty()
        if (action == ACTION_DISCONNECT) {
            EtdeckApp.from(this).controller.disconnectAsync("通知栏断开 No-TUN")
            stopSelf()
            return START_NOT_STICKY
        }
        if (action == ACTION_STOP) {
            runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
            stopSelf()
            return START_NOT_STICKY
        }

        val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "ETDeck No-TUN 转发运行中" }
        val subtitle = intent?.getStringExtra(EXTRA_SUBTITLE).orEmpty().ifBlank { "不占用系统 VPN 槽位" }
        val notification = buildNotification(title, subtitle)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        EtdeckTileService.requestUpdate(this)
        return START_STICKY
    }

    override fun onDestroy() {
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        EtdeckTileService.requestUpdate(this)
        super.onDestroy()
    }

    private fun buildNotification(title: String, subtitle: String): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "ETDeck No-TUN 端口转发", NotificationManager.IMPORTANCE_LOW),
            )
        }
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
            2,
            Intent(this, EtdeckKeepAliveService::class.java).apply {
                action = ACTION_DISCONNECT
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

    companion object {
        private const val CHANNEL_ID = "etdeck_notun_channel"
        private const val NOTIFICATION_ID = 18512
        private const val ACTION_START = "com.wgq.easytier.notun.START"
        private const val ACTION_STOP = "com.wgq.easytier.notun.STOP"
        private const val ACTION_DISCONNECT = "com.wgq.easytier.notun.DISCONNECT"
        private const val EXTRA_TITLE = "extra_title"
        private const val EXTRA_SUBTITLE = "extra_subtitle"

        fun start(context: Context, title: String, subtitle: String) {
            val intent = Intent(context, EtdeckKeepAliveService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_SUBTITLE, subtitle)
            }
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            runCatching {
                context.stopService(Intent(context, EtdeckKeepAliveService::class.java))
            }
        }
    }
}
