package app.folio.mobile

import android.app.Application
import app.folio.core.FolioApi
import app.folio.mobile.security.KeystoreTokenStore
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/** Turns what a person types ("192.168.1.20:3000", "erp.mycompany.com", "https://...") into a clean base URL, or null when it is not acceptable. Release builds accept https only. */
fun normalizeServerUrl(raw: String, allowHttp: Boolean): String? {
    var s = raw.trim().trimEnd('/'); if (s.isEmpty()) return null
    if (!s.contains("://")) {
        val local = Regex("^(localhost|\\d{1,3}(\\.\\d{1,3}){3}|[^/:]*\\.local)(:\\d+)?(/|$)").containsMatchIn(s)
        s = (if (allowHttp && local) "http://" else "https://") + s
    }
    val u = s.toHttpUrlOrNull() ?: return null
    if (u.scheme != "https" && !(allowHttp && u.scheme == "http")) return null
    val defaultPort = if (u.scheme == "https") 443 else 80
    return "${u.scheme}://${u.host}${if (u.port != defaultPort) ":${u.port}" else ""}"
}

class FolioApp : Application() {
    lateinit var api: FolioApi; private set
    private lateinit var http: OkHttpClient; private lateinit var store: KeystoreTokenStore
    private val prefs by lazy { getSharedPreferences("server", MODE_PRIVATE) }
    /** The address the person chose on the sign-in screen (kept on this phone), else the one built into the app. */
    val serverUrl: String get() = prefs.getString("url", null) ?: BuildConfig.SERVER_URL
    override fun onCreate() {
        super.onCreate()
        http = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).callTimeout(45, TimeUnit.SECONDS).build(); store = KeystoreTokenStore(this)
        api = runCatching { build(serverUrl) }.getOrElse { build(BuildConfig.SERVER_URL) }
    }
    private fun build(url: String) = FolioApi(url, store, http, deviceName = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}", allowInsecure = BuildConfig.ALLOW_INSECURE)
    /** Point the app at another server. Returns false (and changes nothing) when the address is not acceptable. */
    fun setServer(raw: String): Boolean {
        val url = normalizeServerUrl(raw, BuildConfig.ALLOW_INSECURE) ?: return false
        if (url == serverUrl) return true
        val next = runCatching { build(url) }.getOrNull() ?: return false
        prefs.edit().putString("url", url).apply(); api = next; return true
    }
}
