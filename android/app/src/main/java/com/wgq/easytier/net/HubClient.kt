package com.wgq.easytier.net

import android.net.Uri
import com.wgq.easytier.model.ConnectUriConfig
import com.wgq.easytier.model.DeviceLease
import com.wgq.easytier.model.LeaseListResponse
import com.wgq.easytier.model.LoginResponse
import com.wgq.easytier.model.MeshProfile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.X509TrustManager

class HubApiException(val statusCode: Int, message: String) : IOException(message)

/**
 * HTTPS client for remote `etdeck-hub` with strict SHA-256 TOFU TLS certificate pinning.
 * Mirrors Go `internal/hub/client.go`: rejects non-HTTPS URLs, redirects, and mismatched fingerprints.
 */
class HubClient(
    rawBaseUrl: String,
    private val token: String = "",
    expectedFingerprint: String = "",
) {
    private val baseUrl = rawBaseUrl.trim().trimEnd('/')
    private val expectedFp = normalizeFingerprint(expectedFingerprint)
    private val observedFp = AtomicReference("")
    private val httpClient: OkHttpClient

    init {
        if (!baseUrl.lowercase().startsWith("https://")) {
            throw IllegalArgumentException("安全策略限制：Hub 客户端仅允许通过 HTTPS 通信")
        }
        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                if (chain.isNullOrEmpty()) {
                    throw CertificateException("远端 Hub 未提供 TLS 证书")
                }
                val fp = certFingerprint(chain[0].encoded)
                observedFp.set(fp)
                if (expectedFp.isNotEmpty() && expectedFp != fp) {
                    throw CertificateException("远端 Hub TLS 证书指纹不匹配（期望 $expectedFp，实际 $fp）")
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val sslContext = SSLContext.getInstance("TLSv1.2").apply {
            init(null, arrayOf(trustManager), SecureRandom())
        }
        val hostnameVerifier = HostnameVerifier { _, session ->
            val certs = runCatching { session.peerCertificates }.getOrNull()
            if (certs.isNullOrEmpty()) return@HostnameVerifier false
            val fp = certFingerprint(certs[0].encoded)
            observedFp.compareAndSet("", fp)
            expectedFp.isEmpty() || expectedFp == fp
        }
        httpClient = OkHttpClient.Builder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .hostnameVerifier(hostnameVerifier)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }

    fun observedFingerprint(): String = observedFp.get()

    suspend fun login(username: String, password: String): LoginResponse = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("username", username.trim())
            put("password", password)
        }
        val data = requestJson("POST", "/hub/api/v1/auth/login", payload)
        val userObj = data.optJSONObject("user") ?: JSONObject()
        val profObj = data.optJSONObject("profile") ?: JSONObject()
        LoginResponse(
            token = data.getString("token"),
            username = userObj.optString("username", username.trim()),
            role = userObj.optString("role", "user"),
            profile = MeshProfile.fromJson(profObj),
            observedFingerprint = observedFingerprint(),
        )
    }

    suspend fun logout() = withContext(Dispatchers.IO) {
        runCatching { requestJson("POST", "/hub/api/v1/auth/logout", null) }
        Unit
    }

    suspend fun meshProfileForDevice(deviceId: String, hostname: String): MeshProfile = withContext(Dispatchers.IO) {
        val params = mutableListOf<String>()
        if (deviceId.isNotBlank()) {
            params.add("device_id=${URLEncoder.encode(deviceId.trim(), "UTF-8")}")
        }
        if (hostname.isNotBlank()) {
            params.add("hostname=${URLEncoder.encode(hostname.trim(), "UTF-8")}")
        }
        val suffix = if (params.isEmpty()) "" else "?${params.joinToString("&")}"
        val data = requestJson("GET", "/hub/api/v1/mesh/profile$suffix", null)
        MeshProfile.fromJson(data)
    }

    suspend fun listLeases(): LeaseListResponse = withContext(Dispatchers.IO) {
        val data = requestJson("GET", "/hub/api/v1/mesh/leases", null)
        val arr = data.optJSONArray("leases")
        val list = mutableListOf<DeviceLease>()
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                list.add(DeviceLease.fromJson(obj))
            }
        }
        LeaseListResponse(
            leases = list,
            networkCidr = data.optString("networkCidr", "10.144.0.0/24"),
            serverIpv4 = data.optString("serverIpv4", "10.144.0.1/24"),
        )
    }

    suspend fun deleteLease(deviceId: String) = withContext(Dispatchers.IO) {
        val enc = URLEncoder.encode(deviceId.trim(), "UTF-8")
        requestJson("DELETE", "/hub/api/v1/mesh/leases/$enc", null)
        Unit
    }

    suspend fun changePassword(oldPassword: String, newPassword: String) = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("oldPassword", oldPassword)
            put("newPassword", newPassword)
        }
        requestJson("POST", "/hub/api/v1/me/password", payload)
        Unit
    }

    private fun requestJson(method: String, path: String, body: JSONObject?): JSONObject {
        val builder = Request.Builder()
            .url(baseUrl + path)
            .header("Accept", "application/json")
        if (token.isNotBlank()) {
            builder.header("Authorization", "Bearer $token")
        }
        when (method) {
            "GET" -> builder.get()
            "DELETE" -> builder.delete()
            else -> {
                val media = "application/json; charset=utf-8".toMediaType()
                val raw = (body?.toString() ?: "{}").toRequestBody(media)
                builder.method(method, raw)
            }
        }
        httpClient.newCall(builder.build()).execute().use { resp ->
            val hs = resp.handshake
            val peerCerts = hs?.peerCertificates
            if (peerCerts.isNullOrEmpty()) {
                throw SSLPeerUnverifiedException("远端 Hub 响应缺少有效 TLS 证书")
            }
            val fp = certFingerprint(peerCerts[0].encoded)
            if (expectedFp.isNotEmpty() && expectedFp != fp) {
                throw SSLPeerUnverifiedException("远端 Hub TLS 证书指纹不匹配（期望 $expectedFp，实际 $fp）")
            }
            observedFp.compareAndSet("", fp)

            if (resp.code in 300..399) {
                throw HubApiException(resp.code, "远端 Hub 返回意外重定向 (HTTP ${resp.code})，已拒绝")
            }
            val rawBody = resp.body?.string().orEmpty()
            val env = runCatching { JSONObject(rawBody) }.getOrNull()
            if (env == null) {
                if (!resp.isSuccessful) {
                    throw HubApiException(resp.code, "HTTP ${resp.code}: ${rawBody.take(160)}")
                }
                return JSONObject()
            }
            if (!env.optBoolean("ok", false) || !resp.isSuccessful) {
                val msg = env.optString("error").ifBlank { "HTTP ${resp.code}" }
                throw HubApiException(resp.code, msg)
            }
            return env.optJSONObject("data") ?: JSONObject()
        }
    }

    companion object {
        fun normalizeFingerprint(fp: String): String {
            val clean = fp.trim().lowercase()
            if (clean.isEmpty()) return ""
            val body = clean.removePrefix("sha256:").replace(":", "")
            return if (body.length == 64 && body.all { it in '0'..'9' || it in 'a'..'f' }) {
                "sha256:$body"
            } else {
                clean
            }
        }

        fun certFingerprint(der: ByteArray): String {
            val sum = MessageDigest.getInstance("SHA-256").digest(der)
            return "sha256:" + sum.joinToString("") { "%02x".format(it) }
        }

        fun parseEndpoint(raw: String, fallbackPort: Int = 18500): Triple<String, Int, String> {
            val s = raw.trim()
            require(s.isNotEmpty()) { "请填写远程服务器地址" }
            val normalized = if (s.startsWith("https://", true) || s.startsWith("http://", true)) {
                if (s.startsWith("http://", true)) {
                    throw IllegalArgumentException("安全策略限制：远程 Hub 仅支持 https:// 协议")
                }
                s
            } else {
                "https://$s"
            }
            val uri = Uri.parse(normalized)
            if (!uri.userInfo.isNullOrBlank()) {
                throw IllegalArgumentException("安全策略限制：服务器地址不允许内嵌账号密码")
            }
            val host = uri.host?.trim().orEmpty()
            require(host.isNotEmpty()) { "无效的服务器地址: $raw" }
            val port = if (uri.port in 1..65535) uri.port else fallbackPort
            val hostFmt = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
            return Triple(host, port, "https://$hostFmt:$port")
        }

        fun parseConnectUri(raw: String): ConnectUriConfig? {
            val s = raw.trim()
            if (!s.startsWith("etdeck://", ignoreCase = true)) return null
            val uri = runCatching { Uri.parse(s) }.getOrNull() ?: return null
            if (!uri.host.equals("connect", ignoreCase = true)) return null
            val host = uri.getQueryParameter("host")?.trim().orEmpty()
            if (host.isEmpty()) return null
            val port = uri.getQueryParameter("port")?.trim()?.toIntOrNull()?.takeIf { it in 1..65535 } ?: 18500
            val fp = normalizeFingerprint(uri.getQueryParameter("fp").orEmpty())
            val name = uri.getQueryParameter("name")?.trim().orEmpty()
            return ConnectUriConfig(host = host, port = port, fingerprint = fp, name = name)
        }
    }
}
