package com.easytier.jni

fun interface ConfigServerEventCallback {
    fun onEvent(eventJson: String)
}

/**
 * Direct JNI facade matching `easytier/easytier-contrib/easytier-android-jni`.
 * Every symbol signature matches `Java_com_easytier_jni_EasyTierJNI_*` in `libeasytier_android_jni.so`.
 */
object EasyTierJNI {
    @Volatile
    private var loaded: Boolean = false

    @Synchronized
    fun ensureLoaded() {
        if (!loaded) {
            System.loadLibrary("easytier_android_jni")
            loaded = true
        }
    }

    init {
        ensureLoaded()
    }

    @JvmStatic external fun setTunFd(instanceName: String, fd: Int): Int
    @JvmStatic external fun parseConfig(config: String): Int
    @JvmStatic external fun runNetworkInstance(config: String): Int
    @JvmStatic external fun startConfigServerClient(
        url: String,
        hostname: String?,
        machineId: String,
        secureMode: Boolean,
        callback: ConfigServerEventCallback?,
    ): Int
    @JvmStatic external fun stopConfigServerClient(): Int
    @JvmStatic external fun isConfigServerClientConnected(): Boolean
    @JvmStatic external fun retainNetworkInstance(instanceNames: Array<String>?): Int
    @JvmStatic external fun deleteNetworkInstance(instanceName: String): Int
    @JvmStatic external fun collectNetworkInfos(maxLength: Int): String?
    @JvmStatic external fun listInstances(maxLength: Int): String?
    @JvmStatic external fun callJsonRpc(
        serviceName: String,
        methodName: String,
        domainName: String?,
        payloadJson: String,
    ): String?

    @JvmStatic
    fun callJsonRpc(serviceName: String, methodName: String, payloadJson: String): String? {
        return callJsonRpc(serviceName, methodName, null, payloadJson)
    }

    @JvmStatic external fun getLastError(): String?

    @JvmStatic
    fun stopAllInstances(): Int = retainNetworkInstance(null)
}
