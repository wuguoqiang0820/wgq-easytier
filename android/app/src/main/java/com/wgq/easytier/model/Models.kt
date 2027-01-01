package com.wgq.easytier.model

import org.json.JSONArray
import org.json.JSONObject

data class PortForwardRule(
    val proto: String = "tcp",
    val bindAddr: String,
    val dstAddr: String,
    val comment: String = "",
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("proto", proto)
        put("bindAddr", bindAddr)
        put("dstAddr", dstAddr)
        put("comment", comment)
    }

    companion object {
        fun fromJson(obj: JSONObject): PortForwardRule = PortForwardRule(
            proto = obj.optString("proto", "tcp").lowercase().ifBlank { "tcp" },
            bindAddr = obj.optString("bindAddr", "").trim(),
            dstAddr = obj.optString("dstAddr", "").trim(),
            comment = obj.optString("comment", "").trim(),
        )
    }
}

data class ServerAccount(
    val id: String,
    val name: String,
    val host: String,
    val hubPort: Int = 18500,
    val hubUrl: String,
    val certFingerprint: String = "",
    val username: String = "",
    val role: String = "user",
    val sessionToken: String = "",
    val networkName: String = "",
    val assignedIpv4: String = "",
    val localNoTun: Boolean = false,
    val localSocks5Proxy: String = "",
    val enableKcpProxy: Boolean = false,
    val enableQuicProxy: Boolean = false,
    val disallowedApps: List<String> = emptyList(),
    val portForwards: List<PortForwardRule> = emptyList(),
    val updatedAtMs: Long = System.currentTimeMillis(),
) {
    val isLoggedIn: Boolean get() = sessionToken.isNotBlank()

    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        put("host", host)
        put("hubPort", hubPort)
        put("hubUrl", hubUrl)
        put("certFingerprint", certFingerprint)
        put("username", username)
        put("role", role)
        put("sessionToken", sessionToken)
        put("networkName", networkName)
        put("assignedIpv4", assignedIpv4)
        put("localNoTun", localNoTun)
        put("localSocks5Proxy", localSocks5Proxy)
        put("enableKcpProxy", enableKcpProxy)
        put("enableQuicProxy", enableQuicProxy)
        put("disallowedApps", JSONArray(disallowedApps))
        put("portForwards", JSONArray().apply {
            portForwards.forEach { put(it.toJson()) }
        })
        put("updatedAtMs", updatedAtMs)
    }

    companion object {
        fun fromJson(obj: JSONObject): ServerAccount {
            val apps = mutableListOf<String>()
            val appsArr = obj.optJSONArray("disallowedApps")
            if (appsArr != null) {
                for (i in 0 until appsArr.length()) {
                    val pkg = appsArr.optString(i).trim()
                    if (pkg.isNotEmpty()) apps.add(pkg)
                }
            }
            val fwds = mutableListOf<PortForwardRule>()
            val fwdArr = obj.optJSONArray("portForwards")
            if (fwdArr != null) {
                for (i in 0 until fwdArr.length()) {
                    val item = fwdArr.optJSONObject(i) ?: continue
                    val rule = PortForwardRule.fromJson(item)
                    if (rule.bindAddr.isNotBlank() && rule.dstAddr.isNotBlank()) {
                        fwds.add(rule)
                    }
                }
            }
            return ServerAccount(
                id = obj.optString("id"),
                name = obj.optString("name"),
                host = obj.optString("host"),
                hubPort = obj.optInt("hubPort", 18500),
                hubUrl = obj.optString("hubUrl"),
                certFingerprint = obj.optString("certFingerprint"),
                username = obj.optString("username"),
                role = obj.optString("role", "user"),
                sessionToken = obj.optString("sessionToken"),
                networkName = obj.optString("networkName"),
                assignedIpv4 = obj.optString("assignedIpv4"),
                localNoTun = obj.optBoolean("localNoTun", false),
                localSocks5Proxy = obj.optString("localSocks5Proxy"),
                enableKcpProxy = obj.optBoolean("enableKcpProxy", false),
                enableQuicProxy = obj.optBoolean("enableQuicProxy", false),
                disallowedApps = apps,
                portForwards = fwds,
                updatedAtMs = obj.optLong("updatedAtMs", System.currentTimeMillis()),
            )
        }
    }
}

data class DeviceLease(
    val deviceKey: String,
    val userId: String,
    val username: String,
    val deviceId: String,
    val hostname: String,
    val ipv4: String,
    val pinned: Boolean,
    val online: Boolean,
    val lastSeenAt: String,
) {
    companion object {
        fun fromJson(obj: JSONObject): DeviceLease = DeviceLease(
            deviceKey = obj.optString("deviceKey"),
            userId = obj.optString("userId"),
            username = obj.optString("username"),
            deviceId = obj.optString("deviceId"),
            hostname = obj.optString("hostname"),
            ipv4 = obj.optString("ipv4"),
            pinned = obj.optBoolean("pinned", false),
            online = obj.optBoolean("online", false),
            lastSeenAt = obj.optString("lastSeenAt"),
        )
    }
}

data class MeshProfile(
    val publicHost: String,
    val networkName: String,
    val networkSecret: String,
    val configRevision: Long,
    val networkCidr: String,
    val serverIpv4: String,
    val peers: List<String>,
    val assignedIpv4: String,
    val allowedProxyCidrs: List<String>,
    val defaultClientNoTun: Boolean,
    val enableKcpProxy: Boolean,
    val enableQuicProxy: Boolean,
    val easyTierVersion: String,
    val lease: DeviceLease?,
) {
    fun syncFingerprint(): String {
        return listOf(
            configRevision.toString(),
            networkName,
            networkSecret,
            networkCidr,
            assignedIpv4,
            peers.sorted().joinToString(","),
            allowedProxyCidrs.sorted().joinToString(","),
            enableKcpProxy.toString(),
            enableQuicProxy.toString(),
        ).joinToString("|")
    }

    companion object {
        fun fromJson(obj: JSONObject): MeshProfile {
            val peers = mutableListOf<String>()
            obj.optJSONArray("peers")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val s = arr.optString(i).trim()
                    if (s.isNotEmpty()) peers.add(s)
                }
            }
            val cidrs = mutableListOf<String>()
            obj.optJSONArray("allowedProxyCidrs")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val s = arr.optString(i).trim()
                    if (s.isNotEmpty()) cidrs.add(s)
                }
            }
            val leaseObj = obj.optJSONObject("lease")
            return MeshProfile(
                publicHost = obj.optString("publicHost"),
                networkName = obj.optString("networkName"),
                networkSecret = obj.optString("networkSecret"),
                configRevision = obj.optLong("configRevision", 1L),
                networkCidr = obj.optString("networkCidr", "10.144.0.0/24"),
                serverIpv4 = obj.optString("serverIpv4", "10.144.0.1/24"),
                peers = peers,
                assignedIpv4 = obj.optString("assignedIpv4"),
                allowedProxyCidrs = cidrs,
                defaultClientNoTun = obj.optBoolean("defaultClientNoTun", false),
                enableKcpProxy = obj.optBoolean("enableKcpProxy", false),
                enableQuicProxy = obj.optBoolean("enableQuicProxy", false),
                easyTierVersion = obj.optString("easyTierVersion", "2.7.2"),
                lease = leaseObj?.let { DeviceLease.fromJson(it) },
            )
        }
    }
}

data class LoginResponse(
    val token: String,
    val username: String,
    val role: String,
    val profile: MeshProfile,
    val observedFingerprint: String,
)

data class LeaseListResponse(
    val leases: List<DeviceLease>,
    val networkCidr: String,
    val serverIpv4: String,
)

data class TopoPeer(
    val hostname: String,
    val ipv4: String,
    val cost: Int,
    val latencyMs: Double?,
    val protocol: String,
    val natType: String,
    val isSelf: Boolean = false,
) {
    val isDirectP2p: Boolean get() = !isSelf && cost == 1
    val bareIpv4: String get() = ipv4.substringBefore("/").trim()
}

data class ConnectUriConfig(
    val host: String,
    val port: Int,
    val fingerprint: String,
    val name: String,
)

enum class TunnelState {
    STOPPED,
    CONNECTING,
    RUNNING,
    ERROR,
}
