package app.folio.mobile.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Backspace
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.folio.mobile.AppViewModel
import app.folio.mobile.R
import app.folio.mobile.security.PinResult

/** Number pad with dots. Submits by itself when the last digit is typed; [shake] changes to make the dots wiggle after a wrong PIN. */
@Composable fun PinPad(title: String, length: Int, message: String?, shake: Int, resetKey: Any, onComplete: (String) -> Unit, extra: (@Composable () -> Unit)? = null) {
    var pin by remember(resetKey) { mutableStateOf("") }
    val off = remember { Animatable(0f) }
    LaunchedEffect(shake) { if (shake > 0) { repeat(3) { off.animateTo(16f, tween(45)); off.animateTo(-16f, tween(45)) }; off.animateTo(0f, tween(45)) } }
    LaunchedEffect(pin) { if (pin.length == length) { val p = pin; pin = ""; onComplete(p) } }
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text(title, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        Row(Modifier.graphicsLayer { translationX = off.value }, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            repeat(length) { i -> val on = i < pin.length; val sc by animateFloatAsState(if (on) 1f else 0.6f, tween(150), label = "dot")
                Box(Modifier.size(14.dp).graphicsLayer { scaleX = sc; scaleY = sc }.clip(CircleShape).background(if (on) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface.copy(0.25f))) }
        }
        Box(Modifier.height(20.dp)) { message?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 13.sp) } }
        listOf("123", "456", "789").forEach { row -> Row(horizontalArrangement = Arrangement.spacedBy(18.dp)) { row.forEach { d -> PadKey(d.toString()) { if (pin.length < length) pin += d } } } }
        Row(horizontalArrangement = Arrangement.spacedBy(18.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(68.dp), contentAlignment = Alignment.Center) { extra?.invoke() }
            PadKey("0") { if (pin.length < length) pin += "0" }
            Box(Modifier.size(68.dp).clip(CircleShape).clickable { pin = pin.dropLast(1) }, contentAlignment = Alignment.Center) { Icon(Icons.AutoMirrored.Outlined.Backspace, null) }
        }
    }
}

@Composable private fun PadKey(label: String, onClick: () -> Unit) = Box(Modifier.size(68.dp).clip(CircleShape).background(MaterialTheme.colorScheme.onSurface.copy(0.08f)).clickable(onClick = onClick), contentAlignment = Alignment.Center) { Text(label, fontSize = 24.sp) }

/** Shown instead of the sign-in form when the app is opened or comes back after a minute away. The fingerprint button is offered when the phone has one. */
@Composable fun PinLock(vm: AppViewModel, onBiometric: () -> Unit) {
    var msg by remember { mutableStateOf<String?>(null) }; var shake by remember { mutableStateOf(0) }; val ctx = LocalContext.current
    Column(Modifier.fillMaxSize().systemBarsPadding().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        AppLogo(72.dp, Modifier.appear(0)); Spacer(Modifier.height(18.dp))
        PinPad(stringResource(R.string.pin_enter), vm.pinLength, msg, shake, Unit, onComplete = { p ->
            when (val r = vm.checkPin(p)) { is PinResult.Wrong -> { msg = ctx.getString(R.string.pin_wrong, r.left); shake++ }; is PinResult.Locked -> { msg = ctx.getString(R.string.pin_locked, r.seconds.toInt()); shake++ }; else -> {} } },
            extra = { IconButton(onClick = onBiometric) { Icon(Icons.Outlined.Fingerprint, stringResource(R.string.unlock), Modifier.size(32.dp), tint = MaterialTheme.colorScheme.primary) } })
    }
}

@Composable fun PinSetupDialog(onDone: (String) -> Unit, onCancel: () -> Unit) {
    var len by remember { mutableStateOf(4) }; var first by remember { mutableStateOf<String?>(null) }; var err by remember { mutableStateOf<String?>(null) }; var shake by remember { mutableStateOf(0) }
    val mismatch = stringResource(R.string.pin_mismatch)
    AlertDialog(onDismissRequest = onCancel, title = { Text(stringResource(R.string.pin_set)) }, confirmButton = {}, dismissButton = { TextButton(onClick = onCancel) { Text(stringResource(R.string.cancel)) } }, text = {
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
            if (first == null) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { listOf(4, 6).forEach { n -> FilterChip(len == n, { len = n }, label = { Text("$n") }) } }
            Spacer(Modifier.height(12.dp))
            PinPad(stringResource(if (first == null) R.string.pin_new else R.string.pin_confirm), len, err, shake, first ?: len, onComplete = { p ->
                if (first == null) { first = p; err = null } else if (p == first) onDone(p) else { first = null; err = mismatch; shake++ } })
        }
    })
}

@Composable fun PinSettings(vm: AppViewModel) {
    var has by remember { mutableStateOf(vm.hasPin) }; var setup by remember { mutableStateOf(false) }
    GlassCard(Modifier.fillMaxWidth()) {
        Text(stringResource(R.string.pin_title), fontWeight = FontWeight.SemiBold); Text(stringResource(R.string.pin_hint), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.7f))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = { setup = true }) { Text(stringResource(if (has) R.string.pin_change else R.string.pin_set)) }
            if (has) OutlinedButton(onClick = { vm.clearPin(); has = false }) { Text(stringResource(R.string.pin_remove)) }
        }
    }
    if (setup) PinSetupDialog(onDone = { vm.setPin(it); has = true; setup = false }, onCancel = { setup = false })
}

/** Offered once after the first sign-in, because typing a password every time is the slow part. */
@Composable fun PinSuggest(vm: AppViewModel) {
    var show by remember { mutableStateOf(!vm.hasPin && !vm.pinAsked) }; var setup by remember { mutableStateOf(false) }
    if (show && !setup) AlertDialog(onDismissRequest = { vm.pinAsked = true; show = false }, title = { Text(stringResource(R.string.pin_suggest_title)) }, text = { Text(stringResource(R.string.pin_suggest_body)) },
        confirmButton = { TextButton(onClick = { setup = true }) { Text(stringResource(R.string.pin_set)) } }, dismissButton = { TextButton(onClick = { vm.pinAsked = true; show = false }) { Text(stringResource(R.string.later)) } })
    if (setup) PinSetupDialog(onDone = { vm.setPin(it); vm.pinAsked = true; setup = false; show = false }, onCancel = { vm.pinAsked = true; setup = false; show = false })
}

/** Offered once after a password sign-in: the fingerprint then replaces typing the password. */
@Composable fun FingerprintSuggest(vm: AppViewModel) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val can = remember { androidx.biometric.BiometricManager.from(ctx).canAuthenticate(androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG) == androidx.biometric.BiometricManager.BIOMETRIC_SUCCESS }
    var show by remember { mutableStateOf(can && !vm.hasFingerprintLogin && !vm.fingerprintAsked) }
    if (show) AlertDialog(onDismissRequest = { vm.fingerprintAsked = true; show = false }, title = { Text(stringResource(R.string.fp_suggest_title)) }, text = { Text(stringResource(R.string.fp_suggest_body)) },
        confirmButton = { TextButton(onClick = { vm.enableFingerprint(); show = false }) { Text(stringResource(R.string.fp_enable)) } },
        dismissButton = { TextButton(onClick = { vm.fingerprintAsked = true; show = false }) { Text(stringResource(R.string.later)) } })
}
