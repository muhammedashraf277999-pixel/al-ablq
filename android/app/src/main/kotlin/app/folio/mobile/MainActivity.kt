package app.folio.mobile

import android.os.Bundle
import android.os.SystemClock
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.biometric.BiometricManager
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import app.folio.mobile.ui.FolioRoot
import app.folio.mobile.ui.FolioTheme

class MainActivity : FragmentActivity() {
    private val vm: AppViewModel by viewModels()
    private var leftAt = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BuildConfig.ALLOW_INSECURE) window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE) // no screenshots, screen recording or recents thumbnails of company data (test builds, which allow http, skip this so they can be screenshotted)
        enableEdgeToEdge()
        setContent { FolioTheme { FolioRoot(vm, onUnlock = ::authenticate, onFingerprint = ::fingerprintSignIn) } }
    }

    override fun onStop() { super.onStop(); leftAt = SystemClock.elapsedRealtime() }
    override fun onStart() { super.onStart(); if (leftAt != 0L && SystemClock.elapsedRealtime() - leftAt > 60_000) vm.lock() } // re-lock after a minute away

    /** Sign in with the fingerprint alone: the server's challenge is signed by the key in the secure hardware, which Android releases only after a fingerprint match. */
    private fun fingerprintSignIn() {
        lifecycleScope.launch {
            val (cid, challenge, signer) = vm.fingerprintChallenge() ?: return@launch
            val prompt = BiometricPrompt(this@MainActivity, ContextCompat.getMainExecutor(this@MainActivity), object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) { result.cryptoObject?.signature?.let { vm.fingerprintLogin(cid, challenge, it) } }
            })
            prompt.authenticate(BiometricPrompt.PromptInfo.Builder().setTitle(getString(R.string.fp_login)).setNegativeButtonText(getString(R.string.cancel)).setAllowedAuthenticators(BIOMETRIC_STRONG).build(), BiometricPrompt.CryptoObject(signer))
        }
    }

    private fun authenticate() {
        val allowed = BIOMETRIC_STRONG or DEVICE_CREDENTIAL
        if (BiometricManager.from(this).canAuthenticate(allowed) != BiometricManager.BIOMETRIC_SUCCESS) { if (!vm.hasPin) vm.unlocked(); return } // no screen lock on this phone: with an app PIN the PIN pad stays, without one there is nothing to ask
        val prompt = BiometricPrompt(this, ContextCompat.getMainExecutor(this), object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) { vm.unlocked() }
        })
        prompt.authenticate(BiometricPrompt.PromptInfo.Builder().setTitle(getString(R.string.locked_title)).setAllowedAuthenticators(allowed).build())
    }
}
