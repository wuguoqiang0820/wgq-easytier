package com.wgq.easytier.crypto

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.nio.ByteBuffer
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android KeyStore backed AES-256-GCM encrypted file storage.
 * Ensures independent EasyTier Hub session tokens never touch disk in plaintext.
 */
object CryptoVault {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "wgq_easytier_state_aes256_v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_TAG_BITS = 128
    private const val MAGIC: Byte = 0x45 // 'E'
    private const val VERSION: Byte = 0x01

    @Synchronized
    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
        if (existing != null) return existing.secretKey

        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        gen.init(spec)
        return gen.generateKey()
    }

    fun writeEncryptedAtomic(targetFile: File, plainUtf8: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val cipherBytes = cipher.doFinal(plainUtf8.toByteArray(Charsets.UTF_8))

        val buf = ByteBuffer.allocate(2 + 1 + iv.size + cipherBytes.size)
        buf.put(MAGIC)
        buf.put(VERSION)
        buf.put(iv.size.toByte())
        buf.put(iv)
        buf.put(cipherBytes)

        targetFile.parentFile?.mkdirs()
        val tmp = File(targetFile.parentFile, "${targetFile.name}.${System.nanoTime()}.tmp")
        try {
            tmp.writeBytes(buf.array())
            if (!tmp.renameTo(targetFile)) {
                tmp.copyTo(targetFile, overwrite = true)
                tmp.delete()
            }
        } catch (t: Throwable) {
            tmp.delete()
            throw t
        }
    }

    fun readEncryptedOrNull(targetFile: File): String? {
        if (!targetFile.isFile || targetFile.length() < 16L) return null
        return try {
            val raw = targetFile.readBytes()
            val buf = ByteBuffer.wrap(raw)
            val magic = buf.get()
            val ver = buf.get()
            if (magic != MAGIC || ver != VERSION) return null
            val ivLen = buf.get().toInt() and 0xFF
            if (ivLen < 12 || ivLen > 32 || buf.remaining() <= 16) return null
            val iv = ByteArray(ivLen)
            buf.get(iv)
            val cipherBytes = ByteArray(buf.remaining())
            buf.get(cipherBytes)

            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
            String(cipher.doFinal(cipherBytes), Charsets.UTF_8)
        } catch (_: Throwable) {
            null
        }
    }
}
