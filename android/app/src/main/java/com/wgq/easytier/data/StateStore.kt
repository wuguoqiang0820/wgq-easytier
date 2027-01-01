package com.wgq.easytier.data

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.provider.Settings
import com.wgq.easytier.crypto.CryptoVault
import com.wgq.easytier.model.ServerAccount
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.UUID

data class PersistedState(
    val deviceId: String,
    val selectedServerId: String = "",
    val servers: List<ServerAccount> = emptyList(),
)

/**
 * Encrypted local state repository for independent Hub accounts, TOFU certificate
 * fingerprints, per-server preferences, and stable Android deviceId.
 */
class StateStore(private val context: Context) {
    private val stateFile = File(context.filesDir, "etdeck_state.enc")
    private val lock = Any()
    private var cached: PersistedState = loadInternal()

    fun snapshot(): PersistedState = synchronized(lock) { cached }

    fun deviceId(): String = synchronized(lock) { cached.deviceId }

    fun deviceHostname(): String {
        val model = (Build.MODEL ?: "android").trim()
            .replace(Regex("[^A-Za-z0-9._-]+"), "-")
            .trim('-')
            .take(28)
        return if (model.isBlank()) "android-etdeck" else "android-$model"
    }

    fun selectServer(serverId: String): PersistedState = mutate { cur ->
        cur.copy(selectedServerId = serverId)
    }

    fun upsertServer(account: ServerAccount): PersistedState = mutate { cur ->
        val next = cur.servers.toMutableList()
        val idx = next.indexOfFirst { it.id == account.id || (it.host.equals(account.host, true) && it.hubPort == account.hubPort && it.username == account.username) }
        if (idx >= 0) {
            next[idx] = account.copy(id = next[idx].id, updatedAtMs = System.currentTimeMillis())
        } else {
            next.add(0, account.copy(updatedAtMs = System.currentTimeMillis()))
        }
        val selected = if (idx >= 0) next[idx].id else account.id
        cur.copy(selectedServerId = selected, servers = next)
    }

    fun updateServer(serverId: String, transform: (ServerAccount) -> ServerAccount): PersistedState = mutate { cur ->
        val next = cur.servers.map { srv ->
            if (srv.id == serverId) transform(srv).copy(updatedAtMs = System.currentTimeMillis()) else srv
        }
        cur.copy(servers = next)
    }

    fun deleteServer(serverId: String): PersistedState = mutate { cur ->
        val next = cur.servers.filterNot { it.id == serverId }
        val nextSel = if (cur.selectedServerId == serverId) next.firstOrNull()?.id.orEmpty() else cur.selectedServerId
        cur.copy(selectedServerId = nextSel, servers = next)
    }

    private fun mutate(block: (PersistedState) -> PersistedState): PersistedState = synchronized(lock) {
        val updated = block(cached)
        saveInternal(updated)
        cached = updated
        updated
    }

    @SuppressLint("HardwareIds")
    private fun stableDeviceId(): String {
        val androidId = runCatching {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
        }.getOrNull().orEmpty().trim()
        if (androidId.length >= 8 && androidId != "9774d56d682e549c") {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest("${context.packageName}:$androidId".toByteArray(Charsets.UTF_8))
            val hex = digest.joinToString("") { "%02x".format(it) }.take(16)
            return "and-$hex"
        }
        val fallback = UUID.randomUUID().toString().replace("-", "").take(16)
        return "and-$fallback"
    }

    private fun loadInternal(): PersistedState {
        val defaultId = stableDeviceId()
        val raw = CryptoVault.readEncryptedOrNull(stateFile) ?: return PersistedState(deviceId = defaultId)
        return runCatching {
            val obj = JSONObject(raw)
            val devId = obj.optString("deviceId").trim().ifBlank { defaultId }
            val selId = obj.optString("selectedServerId").trim()
            val servers = mutableListOf<ServerAccount>()
            val arr = obj.optJSONArray("servers")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    val parsed = ServerAccount.fromJson(item)
                    if (parsed.id.isNotBlank() && parsed.host.isNotBlank()) {
                        servers.add(parsed)
                    }
                }
            }
            val effectiveSel = if (servers.any { it.id == selId }) selId else servers.firstOrNull()?.id.orEmpty()
            PersistedState(deviceId = devId, selectedServerId = effectiveSel, servers = servers)
        }.getOrElse {
            PersistedState(deviceId = defaultId)
        }
    }

    private fun saveInternal(state: PersistedState) {
        val obj = JSONObject().apply {
            put("version", 1)
            put("deviceId", state.deviceId)
            put("selectedServerId", state.selectedServerId)
            put("servers", JSONArray().apply {
                state.servers.forEach { put(it.toJson()) }
            })
        }
        CryptoVault.writeEncryptedAtomic(stateFile, obj.toString())
    }
}
