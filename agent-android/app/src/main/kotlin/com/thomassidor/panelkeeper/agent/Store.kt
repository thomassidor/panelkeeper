package com.thomassidor.panelkeeper.agent

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import com.thomassidor.panelkeeper.core.Credentials
import com.thomassidor.panelkeeper.core.PinLockout
import com.thomassidor.panelkeeper.core.json
import java.security.KeyStore
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive

/** What a QR code or adb gives the app, to enroll with. */
data class Bootstrap(val controllerUrl: String, val enrollmentToken: String, val name: String) {
    companion object {
        fun from(get: (String) -> String?): Bootstrap? {
            fun field(key: String) = get(key)?.ifBlank { null }
            return Bootstrap(
                field("controllerUrl") ?: return null,
                field("enrollmentToken") ?: return null,
                field("name") ?: "tablet"
            )
        }
    }
}

/**
 * The app's saved state. Writes are synchronous: the credentials can't be fetched twice. Secrets
 * are encrypted with a key from the Android keystore.
 */
@SuppressLint("ApplySharedPref")
class Store(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("panelkeeper", Context.MODE_PRIVATE)

    /** Secrets that are saved but couldn't be read, such as after the keystore lost its key. */
    private val unreadable: MutableSet<String> = ConcurrentHashMap.newKeySet()

    val bootstrap: Bootstrap?
        get() = readSecret("bootstrap") { o -> Bootstrap.from { o[it]?.jsonPrimitive?.content } }

    /** Saves [value], or forgets it if null. Returns whether that worked. */
    fun writeBootstrap(value: Bootstrap?): Boolean = writeSecret(
        "bootstrap",
        value?.let { mapOf("controllerUrl" to it.controllerUrl, "enrollmentToken" to it.enrollmentToken, "name" to it.name) }
    )

    val credentials: Credentials?
        get() = readSecret("credentials") { o ->
            fun field(key: String) = o.getValue(key).jsonPrimitive.content
            Credentials(field("deviceId"), field("deviceSecret"), field("wsUrl"), field("artifactPublicKey"))
        }

    /** Whether there are credentials that can't be read: the panel has to be set up again. */
    val credentialsLost: Boolean
        get() = credentials == null && "credentials" in unreadable

    /** Saves [value], or forgets it if null. Returns whether that worked. */
    fun writeCredentials(value: Credentials?): Boolean = writeSecret(
        "credentials",
        value?.let {
            mapOf(
                "deviceId" to it.deviceId,
                "deviceSecret" to it.deviceSecret,
                "wsUrl" to it.wsUrl,
                "artifactPublicKey" to it.artifactPublicKey
            )
        }
    )

    /** The last config applied, and its version. */
    var config: Pair<JsonObject, Int>?
        get() {
            val text = prefs.getString("config", null) ?: return null
            val json = runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull() ?: return null
            return json to prefs.getInt("configVersion", 0)
        }
        set(value) {
            prefs.edit().putString("config", value?.first?.toString()).putInt("configVersion", value?.second ?: 0).commit()
        }

    var hiddenPackages: Set<String>
        get() = prefs.getStringSet("hiddenPackages", emptySet())!!.toSet()
        set(value) {
            prefs.edit().putStringSet("hiddenPackages", value).commit()
        }

    /** Wrong maintenance PINs, kept over a reboot (Decision 27). */
    var pinLockout: PinLockout
        get() = PinLockout(prefs.getInt("pinWrong", 0), prefs.getLong("pinLockedUntil", 0))
        set(value) {
            prefs.edit().putInt("pinWrong", value.wrong).putLong("pinLockedUntil", value.until).commit()
        }

    /**
     * Decrypts and parses a secret; null if there is none, or if it can't be read: a keystore that
     * lost its key, a damaged value. That is logged and remembered, not thrown, as a crash here
     * would keep the kiosk from ever starting. The value is kept, in case the keystore comes back.
     */
    private fun <T> readSecret(name: String, parse: (JsonObject) -> T?): T? {
        val stored = prefs.getString(name, null) ?: return null
        return try {
            val bytes = Base64.decode(stored, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV_BYTES))
            val text = String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
            parse(Json.parseToJsonElement(text) as JsonObject).also { unreadable -= name }
        } catch (e: Exception) {
            if (unreadable.add(name)) Log.e(Panel.TAG, "can't read the saved $name", e)
            null
        }
    }

    private fun writeSecret(name: String, value: Map<String, String>?): Boolean = try {
        val stored = value?.let {
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.ENCRYPT_MODE, key())
            Base64.encodeToString(cipher.iv + cipher.doFinal(json(it).toString().toByteArray()), Base64.NO_WRAP)
        }
        check(prefs.edit().putString(name, stored).commit()) { "the app's storage didn't take it" }
        unreadable -= name
        true
    } catch (e: Exception) {
        Log.e(Panel.TAG, "can't save the $name", e)
        false
    }

    private fun key(): SecretKey {
        val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keystore.getKey(KEY, null) as SecretKey?)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(spec)
            generateKey()
        }
    }

    private companion object {
        const val KEY = "panelkeeper"
        const val CIPHER = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
    }
}
