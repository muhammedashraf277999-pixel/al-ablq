package app.folio.mobile

import android.app.Application
import app.folio.core.FolioApi
import app.folio.mobile.security.KeystoreTokenStore
import app.folio.core.normalizeServerUrl
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class FolioApp : Application() {
    lateinit var api: FolioApi; private set
    private lateinit var http: OkHttpClient; private lateinit var store: KeystoreTokenStore
    private val prefs by lazy { getSharedPreferences("server", MODE_PRIVATE) }
    /** The address the person chose on the sign-in screen (kept on this phone), else the one built into the app. */
    /** True once the person scanned/imported a code (or typed an address), or the app was built for a specific server. Until then the sign-in screen asks for the code. */
    val hasServer: Boolean get() = prefs.contains("url") || !(BuildConfig.SERVER_URL.contains("folio.example.com") || BuildConfig.SERVER_URL.contains("10.0.2.2"))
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
