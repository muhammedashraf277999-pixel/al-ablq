package app.folio.mobile

import android.app.Application
import app.folio.core.FolioApi
import app.folio.mobile.security.KeystoreTokenStore
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class FolioApp : Application() {
    lateinit var api: FolioApi; private set
    override fun onCreate() {
        super.onCreate()
        val http = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).callTimeout(45, TimeUnit.SECONDS).build()
        api = FolioApi(BuildConfig.SERVER_URL, KeystoreTokenStore(this), http, deviceName = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}", allowInsecure = BuildConfig.ALLOW_INSECURE)
    }
}
