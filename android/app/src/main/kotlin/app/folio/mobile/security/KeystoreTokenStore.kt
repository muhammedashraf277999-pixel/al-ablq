package app.folio.mobile.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.folio.core.TokenStore
import app.folio.core.Tokens
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Tokens are encrypted with an AES-256-GCM key that lives in the Android Keystore (hardware-backed where the device has it) and never leaves it.
 * Only ciphertext reaches SharedPreferences, and backups are disabled in the manifest, so tokens cannot be copied off the phone or restored elsewhere.
 * If the key is invalidated (e.g. a factory reset restored the files but not the Keystore) decryption fails and the user simply signs in again.
 */
class KeystoreTokenStore(context: Context) : TokenStore {
    private val prefs = context.getSharedPreferences("secure_session", Context.MODE_PRIVATE)
    private val alias = "folio_session_v1"

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(alias, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        return gen.generateKey()
    }

    @Synchronized override fun load(): Tokens? {
        val blob = prefs.getString("t", null) ?: return null
        return try {
            val raw = Base64.decode(blob, Base64.NO_WRAP); val iv = raw.copyOfRange(0, 12); val ct = raw.copyOfRange(12, raw.size)
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv)) }
            val j = JSONObject(String(c.doFinal(ct), Charsets.UTF_8)); Tokens(j.getString("a"), j.getString("r"), j.getLong("e"))
        } catch (e: Exception) { prefs.edit().remove("t").apply(); null }
    }

    @Synchronized override fun save(t: Tokens?) {
        if (t == null) { prefs.edit().remove("t").apply(); return }
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val ct = c.doFinal(JSONObject().put("a", t.access).put("r", t.refresh).put("e", t.accessExpiresAtMs).toString().toByteArray(Charsets.UTF_8))
        prefs.edit().putString("t", Base64.encodeToString(c.iv + ct, Base64.NO_WRAP)).apply()
    }

    private val device = SecureBox(context, "secure_device")
    override fun loadDevice(): String? = device.get("d")
    override fun saveDevice(t: String?) = device.put("d", t)
}
