package app.folio.mobile.security

import android.content.Context
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

sealed interface PinResult { object Ok : PinResult; data class Wrong(val left: Int) : PinResult; data class Locked(val seconds: Long) : PinResult; object TooMany : PinResult }

/**
 * App PIN (4-6 digits) that replaces typing the password every time the app is opened.
 * Only a salted PBKDF2 hash is kept, inside the Keystore-encrypted box, so it cannot be read or copied off the phone.
 * Wrong guesses slow down (30 s, 1 min, 2 min...) and after 8 the caller signs the user out, so the password is needed again.
 */
class PinStore(context: Context, private val now: () -> Long = System::currentTimeMillis) {
    private val box = SecureBox(context, "pin_secure")
    val isSet: Boolean get() = box.get("h") != null
    val length: Int get() = box.get("l")?.toIntOrNull() ?: 6

    private fun hash(pin: String, salt: ByteArray): ByteArray =
        SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(PBEKeySpec(pin.toCharArray(), salt, 120_000, 256)).encoded

    fun set(pin: String) {
        require(pin.length in 4..6 && pin.all { it.isDigit() })
        val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }
        box.put("s", salt.joinToString("") { "%02x".format(it) }); box.put("h", hash(pin, salt).joinToString("") { "%02x".format(it) }); box.put("f", "0"); box.put("u", "0"); box.put("l", pin.length.toString())
    }

    fun clear() { listOf("s", "h", "f", "u", "l").forEach { box.put(it, null) } }

    private fun unhex(s: String) = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

    @Synchronized fun check(pin: String): PinResult {
        val h = box.get("h") ?: return PinResult.TooMany; val s = box.get("s") ?: return PinResult.TooMany
        val until = box.get("u")?.toLongOrNull() ?: 0L; if (now() < until) return PinResult.Locked((until - now() + 999) / 1000)
        val fails = box.get("f")?.toIntOrNull() ?: 0
        if (MessageDigest.isEqual(unhex(h), hash(pin, unhex(s)))) { box.put("f", "0"); box.put("u", "0"); return PinResult.Ok }
        val n = fails + 1; box.put("f", n.toString())
        if (n >= 8) return PinResult.TooMany
        if (n >= 3) { val wait = 30_000L shl (n - 3).coerceAtMost(6); box.put("u", (now() + wait).toString()); return PinResult.Locked(wait / 1000) }
        return PinResult.Wrong(3 - n)
    }
}
