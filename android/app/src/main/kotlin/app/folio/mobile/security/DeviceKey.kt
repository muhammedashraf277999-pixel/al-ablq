package app.folio.mobile.security

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/** The phone's fingerprint sign-in key: an EC P-256 key inside the secure hardware that can be used only right after a fingerprint / face check,
 *  and that is destroyed by Android if a new fingerprint is added. Its private half never leaves the chip; the server holds the public half. */
object DeviceKey {
    private const val ALIAS = "muhandes_fingerprint_login"
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun exists(): Boolean = runCatching { store().containsAlias(ALIAS) }.getOrDefault(false)
    fun delete() { runCatching { store().deleteEntry(ALIAS) } }

    /** Creates a fresh key and returns its public half (X.509, base64) for the server. */
    fun create(): String {
        delete()
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
            .apply { if (Build.VERSION.SDK_INT >= 30) setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG) else @Suppress("DEPRECATION") setUserAuthenticationValidityDurationSeconds(-1) }
            .build()
        val pair = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply { initialize(spec) }.generateKeyPair()
        return Base64.encodeToString(pair.public.encoded, Base64.NO_WRAP)
    }

    /** A signer ready to be handed to the fingerprint prompt, or null when the key is gone or was invalidated (a new fingerprint was enrolled). */
    fun signer(): Signature? = try {
        val key = store().getKey(ALIAS, null) as? PrivateKey
        key?.let { Signature.getInstance("SHA256withECDSA").apply { initSign(it) } }
    } catch (e: KeyPermanentlyInvalidatedException) { delete(); null } catch (e: Exception) { null }

    /** The text the server expects to see signed (see the server's device-key route). */
    fun message(challenge: String, keyId: String) = "muhandes-device-login:$challenge:$keyId".toByteArray()
    fun sign(signer: Signature, challenge: String, keyId: String): String { signer.update(message(challenge, keyId)); return Base64.encodeToString(signer.sign(), Base64.NO_WRAP) }
}
