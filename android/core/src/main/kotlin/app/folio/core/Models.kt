package app.folio.core

import kotlinx.serialization.json.JsonObject

/** Short-lived access token + rotating refresh token. Only the refresh token is long-lived; both live in encrypted storage on the phone. */
data class Tokens(val access: String, val refresh: String, val accessExpiresAtMs: Long)

/** Where tokens are kept. The Android app implements this on top of the Android Keystore; tests use memory. */
interface TokenStore {
    fun load(): Tokens?; fun save(t: Tokens?)
    /** The "this phone is trusted" token the server issues after the first 2FA code, so the code is asked once. Kept apart from the session so signing out does not forget it. */
    fun loadDevice(): String? = null; fun saveDevice(t: String?) {}
}
class MemoryTokenStore(private var t: Tokens? = null) : TokenStore {
    private var device: String? = null
    override fun load() = t; override fun save(t: Tokens?) { this.t = t }
    override fun loadDevice() = device; override fun saveDevice(t: String?) { device = t }
}

class ApiException(val status: Int, val code: String, message: String? = null, val errorId: String? = null) : Exception(message ?: code)
/** The refresh token is dead (revoked, expired or reused): the user must sign in again. */
class SessionExpiredException : Exception("SESSION_EXPIRED")

data class User(val id: String, val fullName: String, val email: String, val isOwner: Boolean)
data class LoginResult(val user: User, val scope: String)
data class GeoFix(val lat: Double, val lng: Double, val accuracyM: Double)
data class Project(val id: String, val code: String, val name: String, val status: String)
data class TaskItem(val id: String, val title: String, val due: String?, val status: String)
data class OpenShift(val clockInAt: String)
data class AttendanceState(val mode: String?, val open: OpenShift?)
typealias Json = JsonObject
data class FinanceKpis(val currency: String, val revenueMinor: Long, val otherIncomeMinor: Long, val expensesMinor: Long, val profitMinor: Long, val previousProfitMinor: Long)
data class Quote(val id: String, val number: String, val clientName: String, val status: String, val currency: String, val totalMinor: Long)
data class Workspace(val planName: String?, val state: String, val seatsUsed: Int, val maxSeats: Int, val daysLeft: Int?, val announcement: String?, val maintenance: Boolean)
data class Company(val tenantId: String, val slug: String, val name: String, val role: String, val current: Boolean)
/** An announcement from the platform owner that must be acknowledged ("I understand"). */
data class Announcement(val id: String, val title: String, val body: String)
/** One signed-in device/browser of this person; [current] is the one making the request. */
data class DeviceSession(val id: String, val device: String, val ip: String?, val lastUsedAt: String?, val current: Boolean)
