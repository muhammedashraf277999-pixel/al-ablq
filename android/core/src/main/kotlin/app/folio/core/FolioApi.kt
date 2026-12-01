package app.folio.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.UUID

/**
 * Talks to the Muhandes Manager server. Security rules enforced here:
 *  - HTTPS only (plain http is accepted only when [allowInsecure] is set, for local development).
 *  - Bearer access token on every call; one automatic refresh on 401, single-flight so parallel calls never rotate the token twice
 *    (a second use of a rotated refresh token would be treated by the server as theft and kill the session).
 *  - When refresh fails the stored tokens are wiped and [SessionExpiredException] is thrown.
 *  - Server error bodies are reduced to a short code; nothing from the response is ever logged.
 */
class FolioApi(
    baseUrl: String,
    private val store: TokenStore,
    private val http: OkHttpClient = OkHttpClient(),
    private val deviceName: String = "android",
    allowInsecure: Boolean = false,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val base = baseUrl.trimEnd('/').also { require(it.startsWith("https://") || (allowInsecure && it.startsWith("http://"))) { "Muhandes Manager server must use https" } }.toHttpUrl()
    private val refreshLock = Mutex()
    private val jsonType = "application/json".toMediaType()
    private val lenient = Json { ignoreUnknownKeys = true }

    // ---------- sign in / out ----------
    suspend fun login(tenant: String, email: String, password: String, totp: String? = null, recoveryCode: String? = null): LoginResult {
        val body = buildJsonObject {
            put("tenant", tenant.trim().lowercase()); put("email", email.trim().lowercase()); put("password", password)
            if (!totp.isNullOrBlank()) put("totp", totp.trim()); if (!recoveryCode.isNullOrBlank()) put("recoveryCode", recoveryCode.trim())
            put("client", "mobile"); put("deviceName", deviceName.take(60)); store.loadDevice()?.let { put("deviceToken", it) }
        }
        val r = raw("POST", "/auth/login", body, auth = false)
        val access = r.str("accessToken"); val refresh = r.str("refreshToken")
        store.save(Tokens(access, refresh, now() + r["expiresIn"]!!.jsonPrimitive.long * 1000))
        r["deviceToken"]?.jsonPrimitive?.contentOrNull?.let { store.saveDevice(it) }
        val u = r["user"]!!.jsonObject
        return LoginResult(User(u.str("id"), u.str("fullName"), u.str("email"), u["isOwner"]?.jsonPrimitive?.boolean ?: false), r.str("scope"))
    }

    // ---------- fingerprint sign-in (a key kept in the phone's secure hardware; only its public half is sent to the server) ----------
    suspend fun registerDeviceKey(publicKeyBase64: String, name: String): String =
        call("POST", "/auth/device-key/register", buildJsonObject { put("publicKey", publicKeyBase64); put("name", name.take(80)) }).str("keyId")
    /** Returns the one-time challenge id and the challenge text to be signed. */
    suspend fun deviceKeyChallenge(tenant: String, keyId: String): Pair<String, String> {
        val r = raw("POST", "/auth/device-key/challenge", buildJsonObject { put("tenant", tenant.trim().lowercase()); put("keyId", keyId) }, auth = false); return r.str("cid") to r.str("challenge")
    }
    suspend fun deviceKeyLogin(cid: String, keyId: String, signatureBase64: String): LoginResult {
        val r = raw("POST", "/auth/device-key/login", buildJsonObject { put("cid", cid); put("keyId", keyId); put("signature", signatureBase64); put("deviceName", deviceName.take(60)) }, auth = false)
        store.save(Tokens(r.str("accessToken"), r.str("refreshToken"), now() + r["expiresIn"]!!.jsonPrimitive.long * 1000))
        val u = r["user"]!!.jsonObject
        return LoginResult(User(u.str("id"), u.str("fullName"), u.str("email"), u["isOwner"]?.jsonPrimitive?.boolean ?: false), r.str("scope"))
    }

    suspend fun logout() {
        val t = store.load()
        store.save(null) // the phone forgets first; revoking on the server is best-effort
        if (t != null) runCatching { raw("POST", "/auth/logout", buildJsonObject { put("client", "mobile"); put("refreshToken", t.refresh) }, auth = false) }
    }
    val signedIn: Boolean get() = store.load() != null

    // ---------- data ----------
    suspend fun me(): Json = call("GET", "/auth/me")
    suspend fun dashboard(): Json = call("GET", "/dashboard")
    suspend fun tasks(): List<TaskItem> = call("GET", "/tasks")["tasks"]!!.jsonArray.map { it.jsonObject }.map { TaskItem(it.str("id"), it.str("title"), it["dueOn"]?.jsonPrimitive?.contentOrNull, it.str("status")) }
    suspend fun completeTask(id: String) { call("PATCH", "/tasks/$id", buildJsonObject { put("status", "DONE") }) }
    /** Projects the user may see. The server pages its change feed, so follow the cursor until it says there is no more. */
    suspend fun projects(): List<Project> {
        val byId = LinkedHashMap<String, Project>(); var query = "?entity=projects"
        repeat(50) { // 50 pages is far beyond any real office; the cap only guards against a misbehaving server
            val r = call("GET", "/sync/changes$query")
            for (e in r["changes"]!!.jsonObject["projects"]!!.jsonArray.map { it.jsonObject }) {
                val id = e.str("id"); if (e["deletedAt"].let { it != null && it !is JsonNull }) byId.remove(id) else byId[id] = Project(id, e.str("code"), e.str("name"), e.str("status"))
            }
            val n = r["next"]?.jsonObject?.get("projects")?.jsonObject ?: return byId.values.toList()
            query = "?entity=projects&since=${n.str("since")}&afterId=${n.str("afterId")}"
        }
        return byId.values.toList()
    }
    /** Plan, licence state and seat usage of the company, plus the developer's announcement / maintenance flag (same data the web sidebar shows). */
    suspend fun workspace(): Workspace { val m = me(); val l = m["license"]!!.jsonObject; val sys = m["system"]?.jsonObject
        return Workspace(l["planName"]?.jsonPrimitive?.contentOrNull, l.str("state"), (m["usage"] as? JsonObject)?.get("seats")?.jsonPrimitive?.intOrNull ?: 0, l["maxUsers"]?.jsonPrimitive?.intOrNull ?: 0, l["daysLeft"]?.jsonPrimitive?.intOrNull,
            sys?.get("announcement")?.takeIf { it !is JsonNull }?.jsonObject?.get("text")?.jsonPrimitive?.contentOrNull, sys?.get("maintenance")?.jsonObject?.get("on")?.jsonPrimitive?.booleanOrNull == true) }

    /** Companies linked to this person (company switcher). */
    suspend fun companies(): List<Company> = call("GET", "/me/companies")["companies"]!!.jsonArray.map { it.jsonObject }.map { Company(it.str("tenantId"), it.str("slug"), it.str("name"), it["role"]?.jsonPrimitive?.contentOrNull ?: "", it["current"]?.jsonPrimitive?.boolean == true) }
    /** Switches the session to another linked company. The server asks for this account's 2FA code ([ApiException] code TOTP_REQUIRED) unless one was entered in the last 10 minutes. */
    suspend fun switchCompany(tenantId: String, totp: String? = null) {
        val r = call("POST", "/me/companies/switch", buildJsonObject { put("tenantId", tenantId); if (!totp.isNullOrBlank()) put("totp", totp.trim()) })
        store.save(Tokens(r.str("accessToken"), r.str("refreshToken"), now() + r["expiresIn"]!!.jsonPrimitive.long * 1000))
    }

    /** Owners and people with the finance permission. The server enforces it too; this only decides whether to show the tab. */
    suspend fun canSeeFinance(): Boolean { val m = me(); return m["user"]!!.jsonObject["isOwner"]?.jsonPrimitive?.boolean == true || m["permissions"]?.jsonObject?.get("finance")?.jsonArray?.any { it.jsonPrimitive.content == "view" } == true }
    suspend fun financeSummary(from: String, to: String): List<FinanceKpis> = call("GET", "/finance/summary?from=$from&to=$to")["currencies"]!!.jsonObject.map { (cur, v) ->
        val t = v.jsonObject["totals"]!!.jsonObject; FinanceKpis(cur, t.long("revenue"), t.long("otherIncome"), t.long("expenses"), t.long("profit"), v.jsonObject["previous"]!!.jsonObject.long("profit")) }
    suspend fun receivables(): Map<String, Long> = call("GET", "/finance/receivables")["currencies"]!!.jsonObject.mapValues { it.value.jsonObject.long("totalMinor") }
    suspend fun quotes(): List<Quote> = call("GET", "/quotes")["quotes"]!!.jsonArray.map { it.jsonObject }.map { Quote(it.str("id"), it.str("number"), it.str("clientName"), it.str("status"), it.str("currency"), it.long("totalMinor")) }

    /** opId and id are chosen by the caller so a queued (offline) entry can be re-sent safely: the server applies the same operation id only once. */
    suspend fun logTime(projectId: String, minutes: Int, workDate: String, note: String? = null, opId: String = uuidV7(), id: String = uuidV7()) {
        val op = buildJsonObject {
            put("opId", opId); put("entity", "time_entry"); put("op", "create"); put("id", id)
            put("data", buildJsonObject { put("projectId", projectId); put("workDate", workDate); put("minutes", minutes); if (!note.isNullOrBlank()) put("note", note) })
        }
        val res = call("POST", "/sync", buildJsonObject { put("ops", JsonArray(listOf(op))) })["results"]!!.jsonArray.first().jsonObject
        if (res.str("status") != "APPLIED") throw ApiException(409, res["error"]?.jsonObject?.get("code")?.jsonPrimitive?.contentOrNull ?: res.str("status"))
    }
    suspend fun attendance(): AttendanceState { val r = call("GET", "/attendance/me"); return AttendanceState(r["mode"]?.jsonPrimitive?.contentOrNull, r["open"]?.takeIf { it !is JsonNull }?.jsonObject?.let { OpenShift(it.str("clockInAt")) }) }
    suspend fun clockIn(fix: GeoFix?) { call("POST", "/attendance/clock-in", geoBody(fix)) }
    suspend fun clockOut(fix: GeoFix?) { call("POST", "/attendance/clock-out", geoBody(fix)) }
    suspend fun deleteAccount(password: String) { call("POST", "/me/delete-account", buildJsonObject { put("password", password) }); store.save(null) }
    /** Firebase token of this phone (see push/README.md). Registered after sign-in, removed before sign-out. */
    suspend fun registerPushToken(token: String) { call("POST", "/me/push-token", buildJsonObject { put("token", token) }) }
    suspend fun unregisterPushToken(token: String) { call("DELETE", "/me/push-token", buildJsonObject { put("token", token) }) }
    // ---------- office computer (Master Node) ----------
    suspend fun lanNodes(): List<LanNode> = call("GET", "/lan/nodes")["nodes"]?.jsonArray.orEmpty().map { it.jsonObject }.map { LanNode(it.str("id"), it.str("name"), it.str("url"), it.str("certSha256")) }
    suspend fun lanGrant(nodeId: String): LanGrant { val r = call("POST", "/auth/lan-grant", buildJsonObject { put("nodeId", nodeId) }); return LanGrant(r.str("grant"), java.time.Instant.parse(r.str("expiresAt")).toEpochMilli()) }
    // ---------- announcements and devices ----------
    /** Announcements the platform owner asked everyone to acknowledge. Reading them is tracked by the notification list; this is the "I understand" step. */
    suspend fun pendingAnnouncements(): List<Announcement> = call("GET", "/announcements/pending")["announcements"]?.jsonArray.orEmpty().map { it.jsonObject }.map { Announcement(it.str("id"), it.str("title"), it["body"]?.jsonPrimitive?.contentOrNull ?: "") }
    suspend fun ackAnnouncement(id: String) { call("POST", "/announcements/$id/ack") }
    suspend fun sessions(): List<DeviceSession> = call("GET", "/me/sessions")["sessions"]?.jsonArray.orEmpty().map { it.jsonObject }.map { DeviceSession(it.str("id"), it["device"]?.jsonPrimitive?.contentOrNull ?: "", it["ip"]?.jsonPrimitive?.contentOrNull, it["lastUsedAt"]?.jsonPrimitive?.contentOrNull, it["current"]?.jsonPrimitive?.booleanOrNull == true) }
    suspend fun revokeSession(id: String) { call("DELETE", "/me/sessions/$id") }
    suspend fun revokeOtherSessions() { call("POST", "/me/sessions/revoke-others") }
    suspend fun appConfig(): Json = raw("GET", "/public/app-config", null, auth = false)

    private fun geoBody(f: GeoFix?) = buildJsonObject { if (f != null) put("location", buildJsonObject { put("lat", f.lat); put("lng", f.lng); put("accuracyM", f.accuracyM) }) }

    // ---------- plumbing ----------
    /** Authenticated call with transparent refresh. */
    suspend fun call(method: String, path: String, body: JsonObject? = null): Json {
        try { return raw(method, path, body, auth = true) }
        catch (e: ApiException) {
            if (e.status != 401 || e.code != "UNAUTHORIZED") throw e // only a missing/expired access token is worth a refresh; TOTP_REQUIRED, SESSION_REVOKED etc. are answers
            refresh(failedAccess = store.load()?.access)
            return raw(method, path, body, auth = true)
        }
    }

    private suspend fun refresh(failedAccess: String?) = refreshLock.withLock {
        val t = store.load() ?: throw SessionExpiredException()
        if (failedAccess != null && t.access != failedAccess) return@withLock // another caller already refreshed while we waited
        try {
            val r = raw("POST", "/auth/refresh", buildJsonObject { put("client", "mobile"); put("refreshToken", t.refresh) }, auth = false)
            store.save(Tokens(r.str("accessToken"), r.str("refreshToken"), now() + r["expiresIn"]!!.jsonPrimitive.long * 1000))
        } catch (e: ApiException) {
            if (e.status == 401 || e.status == 403) { store.save(null); throw SessionExpiredException() }
            throw e
        }
    }

    private suspend fun raw(method: String, path: String, body: JsonObject?, auth: Boolean): Json = withContext(Dispatchers.IO) {
        val url = base.newBuilder().encodedPath("/api" + path.substringBefore('?')).also { b -> path.substringAfter('?', "").takeIf { it.isNotEmpty() }?.let { b.encodedQuery(it) } }.build()
        val rb = Request.Builder().url(url).header("Accept", "application/json")
        if (auth) store.load()?.let { rb.header("Authorization", "Bearer ${it.access}") }
        val payload = (body ?: if (method == "GET") null else buildJsonObject {})?.toString()?.toRequestBody(jsonType)
        http.newCall(rb.method(method, payload).build()).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                val err = runCatching { lenient.parseToJsonElement(text).jsonObject["error"]?.jsonObject }.getOrNull()
                throw ApiException(resp.code, err?.get("code")?.jsonPrimitive?.contentOrNull ?: "HTTP_${resp.code}", err?.get("message")?.jsonPrimitive?.contentOrNull, err?.get("errorId")?.jsonPrimitive?.contentOrNull?.takeIf { Regex("^err_[0-9a-f]{6,32}$").matches(it) })   // only a well-formed reference is kept
            }
            if (text.isBlank()) JsonObject(emptyMap()) else lenient.parseToJsonElement(text).jsonObject
        }
    }
}

private fun JsonObject.str(k: String) = this[k]!!.jsonPrimitive.content
private fun JsonObject.long(k: String) = this[k]!!.jsonPrimitive.long
/** UUIDv7: the server requires time-ordered ids for sync operations. */
fun uuidV7(rnd: java.security.SecureRandom = java.security.SecureRandom()): String {
    val b = ByteArray(16).also { rnd.nextBytes(it) }; val ms = System.currentTimeMillis()
    for (i in 0..5) b[i] = ((ms shr (40 - 8 * i)) and 0xff).toByte()
    b[6] = ((b[6].toInt() and 0x0f) or 0x70).toByte(); b[8] = ((b[8].toInt() and 0x3f) or 0x80).toByte()
    val h = b.joinToString("") { "%02x".format(it) }
    return "${h.substring(0, 8)}-${h.substring(8, 12)}-${h.substring(12, 16)}-${h.substring(16, 20)}-${h.substring(20)}"
}
