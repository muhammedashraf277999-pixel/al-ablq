package app.folio.mobile

import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import app.folio.core.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import app.folio.mobile.security.PinResult
import app.folio.mobile.security.PinStore
import app.folio.mobile.security.DeviceKey
import android.net.ConnectivityManager
import android.net.Network
import kotlinx.coroutines.delay
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.time.LocalDate

enum class Gate { Loading, SignedOut, Locked, SignedIn }

class AppViewModel(app: Application) : AndroidViewModel(app) {
    private val api get() = (getApplication<Application>() as FolioApp).api
    val serverUrl: String get() = (getApplication<Application>() as FolioApp).serverUrl
    fun fail(res: Int) { _error.value = res }
    val hasServer: Boolean get() = (getApplication<Application>() as FolioApp).hasServer
    fun setServer(raw: String): Boolean { val ok = (getApplication<Application>() as FolioApp).setServer(raw); if (!ok) _error.value = R.string.err_server; return ok }
    private val prefs = app.getSharedPreferences("settings", Context.MODE_PRIVATE)
    private val offline = OfflineStore(app); private val pinStore = PinStore(app)
    /** false while the server cannot be reached: the screens then show the last data seen and changes are queued. */
    val online = MutableStateFlow(true); val pending = MutableStateFlow(offline.outbox().size)
    /** true while the cloud is unreachable but the office computer answers on the local network; [lanEntries] are everyone's time entries it holds. */
    val lan = MutableStateFlow(false); val lanEntries = MutableStateFlow<List<LanTime>>(emptyList())
    // ---- fingerprint sign-in ----
    val hasFingerprintLogin: Boolean get() = prefs.getString("dk_id", null) != null && DeviceKey.exists()
    var fingerprintAsked: Boolean get() = prefs.getBoolean("dk_asked", false); set(v) { prefs.edit().putBoolean("dk_asked", v).apply() }
    /** Called after a normal sign-in: makes the key and registers its public half. */
    fun enableFingerprint() = run {
        val pub = DeviceKey.create(); val id = api.registerDeviceKey(pub, android.os.Build.MODEL ?: "Phone")
        prefs.edit().putString("dk_id", id).putString("dk_tenant", prefs.getString("r_tenant", "")).apply(); fingerprintAsked = true; _message.value = R.string.fp_enabled
    }
    fun disableFingerprint() { DeviceKey.delete(); prefs.edit().remove("dk_id").apply() }
    /** First half of a fingerprint sign-in: the server's challenge, plus the signer the fingerprint prompt must unlock. */
    suspend fun fingerprintChallenge(): Triple<String, String, java.security.Signature>? {
        val id = prefs.getString("dk_id", null) ?: return null; val tenant = prefs.getString("dk_tenant", "") ?: return null
        val signer = DeviceKey.signer(); if (signer == null) { disableFingerprint(); _error.value = R.string.fp_invalid; return null }
        val (cid, challenge) = try { api.deviceKeyChallenge(tenant, id) } catch (e: Exception) { _error.value = R.string.err_network; return null }
        return Triple(cid, challenge, signer)
    }
    /** Second half: the fingerprint was accepted, so the signer can sign. */
    fun fingerprintLogin(cid: String, challenge: String, signer: java.security.Signature) = run {
        val id = prefs.getString("dk_id", null) ?: return@run
        val r = api.deviceKeyLogin(cid, id, DeviceKey.sign(signer, challenge, id)); user.value = r.user
        if (r.scope != "full") { api.logout(); _error.value = R.string.err_totp; return@run }
        _gate.value = Gate.SignedIn; refresh()
    }
    val hasPin: Boolean get() = pinStore.isSet
    fun setPin(pin: String) { pinStore.set(pin); prefs.edit().putBoolean("lock", true).apply() }
    fun clearPin() = pinStore.clear()
    val pinLength: Int get() = pinStore.length
    var pinAsked: Boolean get() = prefs.getBoolean("pin_asked", false); set(v) { prefs.edit().putBoolean("pin_asked", v).apply() }
    /** Wrong PIN too many times: the PIN is dropped and the person signs in with the password again. */
    fun checkPin(pin: String): PinResult { val r = pinStore.check(pin); if (r is PinResult.Ok) unlocked() else if (r is PinResult.TooMany) { pinStore.clear(); signOut() }; return r }
    private val _gate = MutableStateFlow(Gate.Loading); val gate: StateFlow<Gate> = _gate.asStateFlow()
    private val _busy = MutableStateFlow(false); val busy = _busy.asStateFlow()
    private val _error = MutableStateFlow<Int?>(null); val error = _error.asStateFlow()     // string resource id, never raw server text
    private val _message = MutableStateFlow<Int?>(null); val message = _message.asStateFlow()
    /** Announcements from the platform owner that must be acknowledged, and this person's signed-in devices (Settings). */
    val announcements = MutableStateFlow<List<Announcement>>(emptyList()); val sessions = MutableStateFlow<List<DeviceSession>>(emptyList())
    private val _errorRef = MutableStateFlow<String?>(null); val errorRef = _errorRef.asStateFlow()   // support reference of a server error (err_xxxx), shown next to the message
    val dashboard = MutableStateFlow<Json?>(null); val projects = MutableStateFlow<List<Project>>(emptyList()); val tasks = MutableStateFlow<List<TaskItem>>(emptyList())
    val attendance = MutableStateFlow<AttendanceState?>(null); val user = MutableStateFlow<User?>(null)
    val companies = MutableStateFlow<List<Company>>(emptyList()); val needCode = MutableStateFlow<String?>(null); val workspace = MutableStateFlow<Workspace?>(null); val canFinance = MutableStateFlow(false); val finance = MutableStateFlow<List<FinanceKpis>>(emptyList()); val receivables = MutableStateFlow<Map<String, Long>>(emptyMap()); val quotes = MutableStateFlow<List<Quote>>(emptyList())
    var lockEnabled: Boolean get() = prefs.getBoolean("lock", true); set(v) { prefs.edit().putBoolean("lock", v).apply() }
    var clock24: Boolean get() = prefs.getBoolean("clock24", true); set(v) { prefs.edit().putBoolean("clock24", v).apply() }

    init {
        runCatching { app.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() { override fun onAvailable(network: Network) { if (_gate.value == Gate.SignedIn && (!online.value || pending.value > 0)) refresh() } }) }
        viewModelScope.launch { while (true) { delay(30_000); if (_gate.value == Gate.SignedIn && (!online.value || pending.value > 0)) refresh() } }
    }
    // The screen is chosen from what is stored on the phone, so the app opens at once; the server version check runs afterwards and never blocks start-up.
    init { viewModelScope.launch {
        val signed = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { api.signedIn }
        if (!signed) _gate.value = Gate.SignedOut else { _gate.value = if (lockEnabled) Gate.Locked else Gate.SignedIn; if (!lockEnabled) refresh() }
        val cfg = runCatching { api.appConfig() }.getOrNull()
        val min = cfg?.get("minAppVersion")?.toString()?.toIntOrNull() ?: 1
        if (min > BuildConfig.VERSION_CODE) { _error.value = R.string.err_update; _gate.value = Gate.SignedOut }
    } }

    fun clearError() { _error.value = null; _errorRef.value = null }; fun clearMessage() { _message.value = null }
    fun lock() { if (lockEnabled && _gate.value == Gate.SignedIn) _gate.value = Gate.Locked }
    fun unlocked() { _gate.value = Gate.SignedIn; refresh() }

    private fun run(block: suspend () -> Unit) { viewModelScope.launch { _busy.value = true; _error.value = null; _errorRef.value = null
        try { block() } catch (e: SessionExpiredException) { wipe() } catch (e: ApiException) { _error.value = messageFor(e.code); _errorRef.value = e.errorId } catch (e: IOException) { _error.value = R.string.err_network } catch (e: Exception) { _error.value = R.string.err_generic }
        finally { _busy.value = false } } }

    private fun messageFor(code: String) = when (code) {
        "INVALID_CREDENTIALS" -> R.string.err_credentials; "TOTP_REQUIRED" -> R.string.err_totp; "PENDING_APPROVAL" -> R.string.err_pending
        "LICENSE_LOCKED", "LICENSE_READ_ONLY", "TENANT_SUSPENDED" -> R.string.err_license; "OUTSIDE_WORK_AREA" -> R.string.err_outside; "LOCATION_REQUIRED", "LOW_ACCURACY" -> R.string.err_location
        "TOO_MANY_ATTEMPTS", "TOO_MANY_REQUESTS" -> R.string.err_too_many; "TENANT_BUSY", "SERVER_BUSY" -> R.string.err_busy; "MAINTENANCE" -> R.string.err_maintenance
        "OWNER_CANNOT_DELETE" -> R.string.owner_cannot_delete; "SWITCH_NEEDS_2FA" -> R.string.err_switch_2fa; else -> R.string.err_generic }

    private fun wipe() { announcements.value = emptyList(); sessions.value = emptyList(); offline.clearLan(); lan.value = false; lanEntries.value = emptyList(); companies.value = emptyList(); needCode.value = null; workspace.value = null; canFinance.value = false; finance.value = emptyList(); receivables.value = emptyMap(); quotes.value = emptyList(); dashboard.value = null; projects.value = emptyList(); tasks.value = emptyList(); attendance.value = null; user.value = null; _gate.value = Gate.SignedOut }

    // "Remember me" keeps only the company code and e-mail on this phone for the next sign-in. The password is never stored.
    val rememberMe: Boolean get() = prefs.getBoolean("remember", true)
    val savedTenant: String get() = if (rememberMe) prefs.getString("r_tenant", "") ?: "" else ""
    val savedEmail: String get() = if (rememberMe) prefs.getString("r_email", "") ?: "" else ""
    private fun saveLogin(tenant: String, email: String, remember: Boolean) = prefs.edit().putBoolean("remember", remember).apply { if (remember) { putString("r_tenant", tenant.trim().lowercase()); putString("r_email", email.trim().lowercase()) } else { remove("r_tenant"); remove("r_email") } }.apply()
    fun login(tenant: String, email: String, password: String, totp: String, recovery: Boolean, remember: Boolean) = run {
        val r = api.login(tenant, email, password, if (recovery) null else totp, if (recovery) totp else null); user.value = r.user
        if (r.scope != "full") { api.logout(); _error.value = R.string.err_totp; return@run }
        saveLogin(tenant, email, remember); _gate.value = Gate.SignedIn; refresh()
    }
    private suspend fun flushOutbox() {
        val me = user.value?.id ?: return; var rejected = 0
        for (op in offline.outbox().filter { it.uid == me }) {
            try { when (op.kind) { "time" -> api.logTime(op.a, op.minutes, op.date, op.note, op.opId, op.id); "task" -> api.completeTask(op.a) }; offline.remove(op.id) }
            catch (e: ApiException) { offline.remove(op.id); rejected++ }   // the server refused it for good (e.g. a locked period): drop it rather than block the queue
        }
        pending.value = offline.outbox().size; if (rejected > 0) _error.value = R.string.err_queue_rejected
    }
    private fun timeOp(op: OutOp) = buildJsonObject {
        put("opId", op.opId); put("entity", "time_entry"); put("op", "create"); put("id", op.id)
        put("data", buildJsonObject { put("projectId", op.a); put("workDate", op.date); put("minutes", op.minutes); if (op.note.isNotBlank()) put("note", op.note) })
    }
    /** While the cloud works: remember where the office computer is and keep a fresh pass for it (the pass lasts 8 hours, so it must be renewed). */
    private suspend fun refreshLanGrant() {
        val n = api.lanNodes().firstOrNull(); if (n == null) { offline.clearLan(); return }
        val cur = offline.loadLan()
        if (cur == null || cur.first != n || cur.second.expiresAtMs - System.currentTimeMillis() < 4 * 3_600_000L) offline.saveLan(n, api.lanGrant(n.id))
    }
    /** Cloud unreachable: use the office computer on the local network if it answers. Time entries made meanwhile go to it (it forwards them to the cloud, once); projects and colleagues' entries are read from it. */
    private suspend fun tryLan(): Boolean {
        val saved = offline.loadLan(); if (saved == null) { lan.value = false; return false }; val (node, g) = saved
        if (g.expiresAtMs <= System.currentTimeMillis()) { lan.value = false; return false }
        val c = LanClient(node, g.grant)
        try {
            if (!c.health()) { lan.value = false; return false }
            val me = user.value?.id; val mine = offline.outbox().filter { it.uid == me && it.kind == "time" }; var rejected = 0
            if (mine.isNotEmpty()) for (r in c.sync(mine.map(::timeOp))) {
                val id = r["opId"]?.jsonPrimitive?.contentOrNull; val st = r["status"]?.jsonPrimitive?.contentOrNull; val op = mine.firstOrNull { it.opId == id } ?: continue
                if (st == "QUEUED" || st == "APPLIED") offline.remove(op.id) else if (r["error"]?.jsonObject?.get("code")?.jsonPrimitive?.contentOrNull != "GRANT_INVALID") { offline.remove(op.id); rejected++ }
            }
            pending.value = offline.outbox().size; if (rejected > 0) _error.value = R.string.err_queue_rejected
            val ch = c.changes(); if (ch.projects.isNotEmpty()) projects.value = ch.projects; lanEntries.value = ch.timeEntries; lan.value = true; return true
        } catch (e: IOException) { lan.value = false } catch (e: ApiException) { lan.value = false }
        return false
    }
    private fun showCache(c: Cache) { if (user.value == null) user.value = c.user; dashboard.value = c.dashboard; projects.value = c.projects; tasks.value = c.tasks }
    fun refresh() = run {
        try {
            if (user.value == null) user.value = api.me()["user"]?.jsonObject?.let { User(it["id"]!!.jsonPrimitive.content, it["fullName"]!!.jsonPrimitive.content, it["email"]!!.jsonPrimitive.content, it["isOwner"]?.jsonPrimitive?.booleanOrNull ?: false) }
            flushOutbox()
            dashboard.value = api.dashboard(); tasks.value = api.tasks(); projects.value = api.projects(); attendance.value = api.attendance()
            companies.value = api.companies(); workspace.value = api.workspace(); canFinance.value = api.canSeeFinance()
            announcements.value = runCatching { api.pendingAnnouncements() }.getOrDefault(emptyList())   // never blocks the rest of the refresh
            if (canFinance.value) { val d = LocalDate.now(); finance.value = api.financeSummary(d.withDayOfMonth(1).toString(), d.withDayOfMonth(d.lengthOfMonth()).toString()); receivables.value = api.receivables(); quotes.value = api.quotes() }
            online.value = true; lan.value = false; offline.saveCache(Cache(dashboard.value, projects.value, tasks.value, user.value))
            runCatching { refreshLanGrant() }
        } catch (e: IOException) { online.value = false; offline.loadCache()?.let { showCache(it) }; tryLan() }   // server unreachable: show what was last seen, no error popup
    }
    fun logTime(projectId: String, minutes: Int, note: String) = run {
        val op = OutOp(uuidV7(), uuidV7(), user.value?.id ?: "", "time", projectId, minutes, LocalDate.now().toString(), note)
        try { api.logTime(projectId, minutes, op.date, note, op.opId, op.id); _message.value = R.string.saved; dashboard.value = api.dashboard() }
        catch (e: IOException) { offline.enqueue(op); pending.value = offline.outbox().size; online.value = false; _message.value = if (tryLan()) R.string.saved_lan else R.string.saved_offline }
    }
    fun completeTask(id: String) = run {
        try { api.completeTask(id); tasks.value = api.tasks(); dashboard.value = api.dashboard() }
        catch (e: IOException) { offline.enqueue(OutOp(uuidV7(), uuidV7(), user.value?.id ?: "", "task", id, 0, "", "")); pending.value = offline.outbox().size; online.value = false
            tasks.value = tasks.value.map { if (it.id == id) it.copy(status = "DONE") else it }; _message.value = R.string.saved_offline }
    }
    fun clock(inOut: Boolean, fix: GeoFix?) = run { if (inOut) api.clockIn(fix) else api.clockOut(fix); attendance.value = api.attendance() }
    fun switchCompany(id: String, totp: String?) = run { try { api.switchCompany(id, totp); needCode.value = null; refresh() } catch (e: ApiException) { if (e.code == "TOTP_REQUIRED") needCode.value = id else throw e } }
    fun dismissCode() { needCode.value = null }
    fun ack(id: String) = run { api.ackAnnouncement(id); announcements.value = announcements.value.filter { it.id != id } }
    fun loadSessions() = run { sessions.value = api.sessions() }
    fun revokeSession(id: String) = run { api.revokeSession(id); sessions.value = api.sessions() }
    fun revokeOtherSessions() = run { api.revokeOtherSessions(); sessions.value = api.sessions() }
    fun signOut() = viewModelScope.launch { api.logout(); wipe() }
    fun deleteAccount(password: String) = run { api.deleteAccount(password); wipe() }
}
