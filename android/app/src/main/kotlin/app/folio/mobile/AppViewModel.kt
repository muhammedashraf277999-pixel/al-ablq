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
import java.io.IOException
import java.time.LocalDate

enum class Gate { Loading, SignedOut, Locked, SignedIn }

class AppViewModel(app: Application) : AndroidViewModel(app) {
    private val api get() = (getApplication<Application>() as FolioApp).api
    val serverUrl: String get() = (getApplication<Application>() as FolioApp).serverUrl
    fun fail(res: Int) { _error.value = res }
    fun setServer(raw: String): Boolean { val ok = (getApplication<Application>() as FolioApp).setServer(raw); if (!ok) _error.value = R.string.err_server; return ok }
    private val prefs = app.getSharedPreferences("settings", Context.MODE_PRIVATE)
    private val _gate = MutableStateFlow(Gate.Loading); val gate: StateFlow<Gate> = _gate.asStateFlow()
    private val _busy = MutableStateFlow(false); val busy = _busy.asStateFlow()
    private val _error = MutableStateFlow<Int?>(null); val error = _error.asStateFlow()     // string resource id, never raw server text
    private val _message = MutableStateFlow<Int?>(null); val message = _message.asStateFlow()
    val dashboard = MutableStateFlow<Json?>(null); val projects = MutableStateFlow<List<Project>>(emptyList()); val tasks = MutableStateFlow<List<TaskItem>>(emptyList())
    val attendance = MutableStateFlow<AttendanceState?>(null); val user = MutableStateFlow<User?>(null)
    val companies = MutableStateFlow<List<Company>>(emptyList()); val needCode = MutableStateFlow<String?>(null); val workspace = MutableStateFlow<Workspace?>(null); val canFinance = MutableStateFlow(false); val finance = MutableStateFlow<List<FinanceKpis>>(emptyList()); val receivables = MutableStateFlow<Map<String, Long>>(emptyMap()); val quotes = MutableStateFlow<List<Quote>>(emptyList())
    var lockEnabled: Boolean get() = prefs.getBoolean("lock", true); set(v) { prefs.edit().putBoolean("lock", v).apply() }
    var clock24: Boolean get() = prefs.getBoolean("clock24", true); set(v) { prefs.edit().putBoolean("clock24", v).apply() }

    // The screen is chosen from what is stored on the phone, so the app opens at once; the server version check runs afterwards and never blocks start-up.
    init { viewModelScope.launch {
        val signed = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { api.signedIn }
        if (!signed) _gate.value = Gate.SignedOut else { _gate.value = if (lockEnabled) Gate.Locked else Gate.SignedIn; if (!lockEnabled) refresh() }
        val cfg = runCatching { api.appConfig() }.getOrNull()
        val min = cfg?.get("minAppVersion")?.toString()?.toIntOrNull() ?: 1
        if (min > BuildConfig.VERSION_CODE) { _error.value = R.string.err_update; _gate.value = Gate.SignedOut }
    } }

    fun clearError() { _error.value = null }; fun clearMessage() { _message.value = null }
    fun lock() { if (lockEnabled && _gate.value == Gate.SignedIn) _gate.value = Gate.Locked }
    fun unlocked() { _gate.value = Gate.SignedIn; refresh() }

    private fun run(block: suspend () -> Unit) { viewModelScope.launch { _busy.value = true; _error.value = null
        try { block() } catch (e: SessionExpiredException) { wipe() } catch (e: ApiException) { _error.value = messageFor(e.code) } catch (e: IOException) { _error.value = R.string.err_network } catch (e: Exception) { _error.value = R.string.err_generic }
        finally { _busy.value = false } } }

    private fun messageFor(code: String) = when (code) {
        "INVALID_CREDENTIALS" -> R.string.err_credentials; "TOTP_REQUIRED" -> R.string.err_totp; "PENDING_APPROVAL" -> R.string.err_pending
        "LICENSE_LOCKED", "LICENSE_READ_ONLY", "TENANT_SUSPENDED" -> R.string.err_license; "OUTSIDE_WORK_AREA" -> R.string.err_outside; "LOCATION_REQUIRED", "LOW_ACCURACY" -> R.string.err_location
        "OWNER_CANNOT_DELETE" -> R.string.owner_cannot_delete; "SWITCH_NEEDS_2FA" -> R.string.err_switch_2fa; else -> R.string.err_generic }

    private fun wipe() { companies.value = emptyList(); needCode.value = null; workspace.value = null; canFinance.value = false; finance.value = emptyList(); receivables.value = emptyMap(); quotes.value = emptyList(); dashboard.value = null; projects.value = emptyList(); tasks.value = emptyList(); attendance.value = null; user.value = null; _gate.value = Gate.SignedOut }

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
    fun refresh() = run {
        dashboard.value = api.dashboard(); tasks.value = api.tasks(); projects.value = api.projects(); attendance.value = api.attendance()
        companies.value = api.companies(); workspace.value = api.workspace(); canFinance.value = api.canSeeFinance()
        if (canFinance.value) { val d = LocalDate.now(); finance.value = api.financeSummary(d.withDayOfMonth(1).toString(), d.withDayOfMonth(d.lengthOfMonth()).toString()); receivables.value = api.receivables(); quotes.value = api.quotes() }
    }
    fun logTime(projectId: String, minutes: Int, note: String) = run { api.logTime(projectId, minutes, LocalDate.now().toString(), note); _message.value = R.string.saved; dashboard.value = api.dashboard() }
    fun completeTask(id: String) = run { api.completeTask(id); tasks.value = api.tasks(); dashboard.value = api.dashboard() }
    fun clock(inOut: Boolean, fix: GeoFix?) = run { if (inOut) api.clockIn(fix) else api.clockOut(fix); attendance.value = api.attendance() }
    fun switchCompany(id: String, totp: String?) = run { try { api.switchCompany(id, totp); needCode.value = null; refresh() } catch (e: ApiException) { if (e.code == "TOTP_REQUIRED") needCode.value = id else throw e } }
    fun dismissCode() { needCode.value = null }
    fun signOut() = viewModelScope.launch { api.logout(); wipe() }
    fun deleteAccount(password: String) = run { api.deleteAccount(password); wipe() }
}
