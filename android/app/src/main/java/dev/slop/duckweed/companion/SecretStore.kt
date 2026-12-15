package dev.slop.duckweed.companion

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

object SecretStore {
    private const val ALIAS = "duckweed-companion-pairing"
    private const val PREFERENCES = "duckweed-secure-pairing"
    private const val VALUE = "credentials"
    private var cachedValue: String? = null
    private var cachedCredentials: List<PairCredentials> = emptyList()
    @Volatile
    private var cachedKey: SecretKey? = null

    private fun key(forceReload: Boolean = false): SecretKey {
        if (!forceReload) cachedKey?.let { return it }
        return synchronized(this) {
            if (!forceReload) cachedKey?.let { return it }
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val loaded = (store.getKey(ALIAS, null) as? SecretKey)
                ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                    init(
                        KeyGenParameterSpec.Builder(
                            ALIAS,
                            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                        )
                            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                            .setKeySize(256)
                            .build(),
                    )
                    generateKey()
                }
            cachedKey = loaded
            loaded
        }
    }

    @Synchronized
    fun save(context: Context, credentials: PairCredentials) {
        val credentialsByPair = loadAll(context)
            .filterNot { it.pairId == credentials.pairId }
            .plus(credentials)
        write(context, credentialsByPair)
    }

    private fun toJson(credentials: PairCredentials): JSONObject = JSONObject()
        .put("pairId", credentials.pairId)
        .put("relayUrl", credentials.relayUrl)
        .put("masterKey", credentials.masterKey)
        .put("receiveToken", credentials.receiveToken)
        .put("deviceId", credentials.deviceId)
        .put("deviceName", credentials.deviceName)

    private fun fromJson(json: JSONObject) = PairCredentials(
        pairId = json.getString("pairId"),
        relayUrl = json.getString("relayUrl"),
        masterKey = json.getString("masterKey"),
        receiveToken = json.getString("receiveToken"),
        deviceId = json.getString("deviceId"),
        deviceName = json.getString("deviceName"),
    )

    private fun write(context: Context, credentials: List<PairCredentials>) {
        val plain = JSONArray()
        credentials.forEach { plain.put(toJson(it)) }
        val encrypted = encryptLocal(plain.toString().toByteArray(Charsets.UTF_8))
        cachedValue = encrypted
        cachedCredentials = credentials
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            .edit()
            .putString(VALUE, encrypted)
            .apply()
    }

    @Synchronized
    fun load(context: Context, pairId: String): PairCredentials? =
        loadAll(context).firstOrNull { it.pairId == pairId }

    @Synchronized
    fun loadAll(context: Context): List<PairCredentials> = runCatching {
        val stored = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            .getString(VALUE, null) ?: return emptyList()
        if (stored == cachedValue) return cachedCredentials
        val raw = String(decryptLocal(stored), Charsets.UTF_8)
        val credentials = if (raw.trimStart().startsWith("[")) {
            val json = JSONArray(raw)
            (0 until json.length()).map { fromJson(json.getJSONObject(it)) }
        } else {
            // Migrate credentials written by versions that only supported one desktop.
            listOf(fromJson(JSONObject(raw)))
        }
        cachedValue = stored
        cachedCredentials = credentials
        credentials
    }.getOrDefault(emptyList())

    @Synchronized
    fun remove(context: Context, pairId: String) {
        val remaining = loadAll(context).filterNot { it.pairId == pairId }
        if (remaining.isEmpty()) {
            clear(context)
        } else {
            write(context, remaining)
        }
    }

    @Synchronized
    fun clear(context: Context) {
        cachedValue = null
        cachedCredentials = emptyList()
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            .edit()
            .remove(VALUE)
            .apply()
    }

    fun encryptLocal(plain: ByteArray): String {
        fun run(forceReload: Boolean): String {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key(forceReload))
            return JSONObject()
                .put("nonce", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                .put("ciphertext", Base64.encodeToString(cipher.doFinal(plain), Base64.NO_WRAP))
                .toString()
        }
        return try {
            run(false)
        } catch (_: GeneralSecurityException) {
            run(true)
        }
    }

    fun decryptLocal(stored: String): ByteArray {
        val wrapper = JSONObject(stored)
        val iv = Base64.decode(wrapper.getString("nonce"), Base64.NO_WRAP)
        val ciphertext = Base64.decode(wrapper.getString("ciphertext"), Base64.NO_WRAP)
        fun run(forceReload: Boolean): ByteArray {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(forceReload), GCMParameterSpec(128, iv))
            return cipher.doFinal(ciphertext)
        }
        return try {
            run(false)
        } catch (_: GeneralSecurityException) {
            run(true)
        }
    }
}
