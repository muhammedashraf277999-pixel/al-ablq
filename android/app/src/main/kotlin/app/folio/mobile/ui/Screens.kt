package app.folio.mobile.ui

import android.Manifest
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.Crossfade
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.folio.core.*
import app.folio.mobile.*
import app.folio.mobile.R
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.common.InputImage
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.input.pointer.pointerInput
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

@Composable fun GlassCard(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) = Surface(
    modifier = modifier, shape = RoundedCornerShape(24.dp), color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.07f),
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.onSurface.copy(alpha = 0.14f)), tonalElevation = 0.dp
) { Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp), content = content) }

@Composable fun FolioRoot(vm: AppViewModel, onUnlock: () -> Unit, onFingerprint: () -> Unit) {
    val gate by vm.gate.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().background(backdrop())) {
        LogoWatermark()
        Crossfade(gate, animationSpec = tween(450), label = "gate") { g ->
            when (g) {
                Gate.Loading -> Splash()
                Gate.SignedOut -> LoginScreen(vm, onFingerprint)
                Gate.Locked -> if (vm.hasPin) PinLock(vm, onUnlock) else LockedScreen(onUnlock)
                Gate.SignedIn -> MainScaffold(vm)
            }
        }
    }
}

/** First thing seen: the logo settles in with a spring and then breathes. */
@Composable fun Splash() {
    val sc = remember { Animatable(0.6f) }; LaunchedEffect(Unit) { sc.animateTo(1f, spring(dampingRatio = 0.5f, stiffness = 200f)) }
    val pulse by rememberInfiniteTransition(label = "p").animateFloat(0.55f, 1f, infiniteRepeatable(tween(1100), RepeatMode.Reverse), label = "a")
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        AppLogo(104.dp, Modifier.graphicsLayer { scaleX = sc.value; scaleY = sc.value })
        Spacer(Modifier.height(18.dp)); Text(stringResource(R.string.app_name), fontSize = 26.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.primary, modifier = Modifier.alpha(pulse))
    }
}

@Composable fun LockedScreen(onUnlock: () -> Unit) {
    LaunchedEffect(Unit) { onUnlock() }
    Column(Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(Icons.Outlined.Lock, null, Modifier.size(56.dp), tint = MaterialTheme.colorScheme.primary); Spacer(Modifier.height(16.dp))
        Text(stringResource(R.string.locked_title), fontSize = 22.sp, fontWeight = FontWeight.SemiBold); Spacer(Modifier.height(20.dp))
        Button(onClick = onUnlock) { Text(stringResource(R.string.unlock)) }
    }
}

/** Reads a connection code from a picked file: a screenshot or photo of the QR code, or a text file holding the muhandes:// link. */
private fun importCode(ctx: android.content.Context, uri: android.net.Uri, onText: (String) -> Unit, onFail: () -> Unit) {
    val type = ctx.contentResolver.getType(uri).orEmpty()
    if (type.startsWith("image/")) {
        runCatching {
            BarcodeScanning.getClient(BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()).process(InputImage.fromFilePath(ctx, uri))
                .addOnSuccessListener { l -> val v = l.firstOrNull()?.rawValue; if (v == null) onFail() else onText(v) }.addOnFailureListener { onFail() }
        }.onFailure { onFail() }
    } else {
        val t = runCatching { ctx.contentResolver.openInputStream(uri)?.use { it.readNBytes(2000).toString(Charsets.UTF_8) } }.getOrNull()
        if (t.isNullOrBlank()) onFail() else onText(t)
    }
}

@Composable fun LoginScreen(vm: AppViewModel, onFingerprint: () -> Unit = {}) {
    var server by remember { mutableStateOf(vm.serverUrl) }; var configured by remember { mutableStateOf(vm.hasServer) }; var manual by remember { mutableStateOf(false) }
    var tenant by remember { mutableStateOf(vm.savedTenant) }; var email by remember { mutableStateOf(vm.savedEmail) }; var remMe by remember { mutableStateOf(vm.rememberMe) }; var pw by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }; var recovery by remember { mutableStateOf(false) }; var askCode by remember { mutableStateOf(false) }
    val busy by vm.busy.collectAsStateWithLifecycle(); val err by vm.error.collectAsStateWithLifecycle(); val ctx = LocalContext.current
    LaunchedEffect(err) { if (err == R.string.err_totp) askCode = true }   // the 6-digit code field appears only when the server asks for it
    // A connection code only fills in the server and company. The password is always typed here, and the server is shown so it can be checked.
    val apply = { raw: String -> val r = parseConnectCode(raw, BuildConfig.ALLOW_INSECURE); if (r == null || !vm.setServer(r.first)) vm.fail(R.string.err_qr) else { server = r.first; configured = true; r.second?.let { tenant = it } } }
    val scan = { GmsBarcodeScanning.getClient(ctx, GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()).startScan().addOnSuccessListener { b -> apply(b.rawValue ?: "") } }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> if (uri != null) importCode(ctx, uri, { apply(it) }, { vm.fail(R.string.err_qr) }) }
    val host = runCatching { java.net.URI(server).authority }.getOrNull() ?: server
    Column(Modifier.fillMaxSize().systemBarsPadding().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        AppLogo(84.dp, Modifier.appear(0).pointerInput(Unit) { detectTapGestures(onLongPress = { manual = !manual }) }); Spacer(Modifier.height(12.dp))   // long-press the logo: type the address by hand
        Text(stringResource(R.string.app_name), fontSize = 34.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.primary, modifier = Modifier.appear(1)); Spacer(Modifier.height(22.dp))
        GlassCard(Modifier.widthIn(max = 460.dp).fillMaxWidth().appear(2)) {
            if (vm.hasFingerprintLogin) { Button(onClick = onFingerprint, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Icon(Icons.Outlined.Fingerprint, null); Spacer(Modifier.width(8.dp)); Text(stringResource(R.string.fp_login)) }
                Text(stringResource(R.string.fp_or), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.6f), modifier = Modifier.align(Alignment.CenterHorizontally)) }
            Text(if (configured) stringResource(R.string.connected_to, host) else stringResource(R.string.need_qr), fontSize = 13.sp, color = if (configured) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface.copy(0.75f))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { scan() }, modifier = Modifier.weight(1f)) { Text(stringResource(R.string.scan_qr)) }
                OutlinedButton(onClick = { pick.launch(arrayOf("image/*", "text/plain")) }, modifier = Modifier.weight(1f)) { Text(stringResource(R.string.import_qr)) }
            }
            if (manual) OutlinedTextField(server, { server = it }, label = { Text(stringResource(R.string.server_address)) }, singleLine = true, modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
            OutlinedTextField(tenant, { tenant = it }, label = { Text(stringResource(R.string.company_code)) }, singleLine = true, modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii))
            OutlinedTextField(email, { email = it }, label = { Text(stringResource(R.string.email)) }, singleLine = true, modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email))
            OutlinedTextField(pw, { pw = it }, label = { Text(stringResource(R.string.password)) }, singleLine = true, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
            AnimatedVisibility(askCode) { Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                OutlinedTextField(code, { code = it.take(if (recovery) 40 else 6) }, label = { Text(stringResource(if (recovery) R.string.recovery else R.string.totp)) }, singleLine = true, modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = if (recovery) KeyboardType.Ascii else KeyboardType.NumberPassword))
                TextButton(onClick = { recovery = !recovery; code = "" }) { Text(stringResource(R.string.recovery)) } } }
            Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(remMe, { remMe = it }); Text(stringResource(R.string.remember_me)) }
            err?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
            Button(onClick = { if (!manual || vm.setServer(server)) vm.login(tenant, email, pw, code, recovery, remMe) }, enabled = !busy && (configured || (manual && server.isNotBlank())) && tenant.isNotBlank() && email.isNotBlank() && pw.isNotBlank(), modifier = Modifier.fillMaxWidth().height(52.dp)) {
                if (busy) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) else Text(stringResource(R.string.sign_in))
            }
        }
    }
}

private enum class Tab(val label: Int, val icon: ImageVector) { Home(R.string.home, Icons.Outlined.Home), Projects(R.string.projects, Icons.Outlined.Folder), Finance(R.string.finance, Icons.Outlined.AccountBalanceWallet), Attendance(R.string.attendance, Icons.Outlined.Place), Tasks(R.string.tasks, Icons.Outlined.TaskAlt), More(R.string.more, Icons.Outlined.Settings) }

@Composable fun MainScaffold(vm: AppViewModel) {
    var tab by remember { mutableStateOf(Tab.Home) }; val snack = remember { SnackbarHostState() }; val msg by vm.message.collectAsStateWithLifecycle(); val err by vm.error.collectAsStateWithLifecycle(); val errRef by vm.errorRef.collectAsStateWithLifecycle()
    val ctx = LocalContext.current; val canFin by vm.canFinance.collectAsStateWithLifecycle()
    LaunchedEffect(msg) { msg?.let { snack.showSnackbar(ctx.getString(it)); vm.clearMessage() } }
    LaunchedEffect(err) { err?.let { snack.showSnackbar(ctx.getString(it) + (errRef?.let { r -> " (" + ctx.getString(R.string.err_ref, r) + ")" } ?: "")); vm.clearError() } }
    Scaffold(containerColor = Color.Transparent, snackbarHost = { SnackbarHost(snack) }, bottomBar = {
        NavigationBar(containerColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.85f)) { Tab.values().filter { it != Tab.Finance || canFin }.forEach { t -> NavigationBarItem(selected = tab == t, onClick = { tab = t }, icon = { Icon(t.icon, null) }, label = { Text(stringResource(t.label)) }) } }
    }) { pad -> Column(Modifier.padding(pad).fillMaxSize()) {
        val on by vm.online.collectAsStateWithLifecycle(); val pend by vm.pending.collectAsStateWithLifecycle(); val inLan by vm.lan.collectAsStateWithLifecycle()
        AnimatedVisibility(!on || pend > 0, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
            Surface(Modifier.fillMaxWidth().statusBarsPadding(), color = (if (inLan) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.secondary).copy(alpha = 0.18f)) {
                Text((if (!on) stringResource(if (inLan) R.string.lan_banner else R.string.offline_banner) else "") + (if (pend > 0) (if (!on) " · " else "") + stringResource(R.string.pending_changes, pend) else ""), Modifier.padding(horizontal = 16.dp, vertical = 8.dp), fontSize = 13.sp, fontWeight = FontWeight.Medium)
            }
        }
        PinSuggest(vm); FingerprintSuggest(vm)
        AnnouncementBanner(vm)
        AnimatedContent(tab, Modifier.weight(1f).fillMaxWidth(), transitionSpec = { (fadeIn(tween(260)) + slideInVertically(tween(260)) { it / 24 }) togetherWith fadeOut(tween(120)) }, label = "tab") { t ->
            when (t) { Tab.Home -> HomeScreen(vm); Tab.Projects -> ProjectsScreen(vm); Tab.Finance -> FinanceScreen(vm); Tab.Attendance -> AttendanceScreen(vm); Tab.Tasks -> TasksScreen(vm); Tab.More -> SettingsScreen(vm) }
        }
    } }
}

/** A notice from the platform owner (maintenance, update...) that asks for an "I understand"; shown on every tab until it is pressed. */
@Composable fun AnnouncementBanner(vm: AppViewModel) {
    val list by vm.announcements.collectAsStateWithLifecycle()
    list.firstOrNull()?.let { a ->
        Surface(Modifier.fillMaxWidth().statusBarsPadding(), color = MaterialTheme.colorScheme.secondary.copy(alpha = 0.18f)) {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(a.title, fontWeight = FontWeight.SemiBold, fontSize = 14.sp); if (a.body.isNotBlank()) Text(a.body, fontSize = 13.sp)
                TextButton(onClick = { vm.ack(a.id) }) { Text(stringResource(R.string.ack_btn)) }
            }
        }
    }
}

/** The devices signed in as this person, with a way to sign any of them out (a lost phone, a shared computer). */
@Composable fun SessionsCard(vm: AppViewModel) {
    val list by vm.sessions.collectAsStateWithLifecycle(); LaunchedEffect(Unit) { vm.loadSessions() }
    if (list.isEmpty()) return
    GlassCard(Modifier.fillMaxWidth()) {
        Text(stringResource(R.string.sessions_title), fontWeight = FontWeight.SemiBold)
        list.forEach { s -> Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) { Text(s.device.ifBlank { "—" }); Text(listOfNotNull(s.ip, s.lastUsedAt?.take(16)?.replace('T', ' ')).joinToString(" · "), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.6f)) }
            if (s.current) Text(stringResource(R.string.session_this), fontSize = 12.sp, color = MaterialTheme.colorScheme.primary) else OutlinedButton(onClick = { vm.revokeSession(s.id) }) { Text(stringResource(R.string.session_signout)) } } }
        if (list.size > 1) TextButton(onClick = { vm.revokeOtherSessions() }) { Text(stringResource(R.string.sessions_signout_others)) }
    }
}

private fun JsonObject?.int(k: String) = this?.get(k)?.jsonPrimitive?.intOrNull ?: 0

@Composable fun HomeScreen(vm: AppViewModel) {
    val d by vm.dashboard.collectAsStateWithLifecycle(); val u by vm.user.collectAsStateWithLifecycle(); val tasks = d?.get("tasks")?.jsonArray.orEmpty().map { it.jsonObject }
    val today = LocalDate.now().toString(); val dueToday = tasks.count { it["due"]?.jsonPrimitive?.contentOrNull == today }; val late = tasks.count { it["overdue"]?.jsonPrimitive?.booleanOrNull == true }
    val hoursToday = d?.get("week")?.jsonArray?.lastOrNull()?.jsonObject.int("minutes") / 60.0
    val hour = LocalDateTime.now().hour; val greet = if (hour in 5..11) R.string.good_morning else if (hour in 12..17) R.string.good_afternoon else R.string.good_evening
    LazyColumn(Modifier.fillMaxSize().systemBarsPadding(), contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item { GlassCard(Modifier.fillMaxWidth().appear(0)) {
            Text(stringResource(greet), color = MaterialTheme.colorScheme.onSurface.copy(0.7f)); Text(u?.fullName?.substringBefore(' ') ?: "", fontSize = 30.sp, fontWeight = FontWeight.Bold)
            LiveClock(vm.clock24)
        } }
        item { LanCard(vm) }
        item { val w by vm.workspace.collectAsStateWithLifecycle()
            // plan, seats and dates are shown only when the server sent them (owner and people with the licence permission); everyone else sees just a notice when the system is paused
            w?.takeIf { it.planName != null }?.let { WorkspaceCard(it) }
            w?.takeIf { it.planName == null && (it.state == "READ_ONLY" || it.state == "LOCKED") }?.let { GlassCard(Modifier.fillMaxWidth()) { Text(stringResource(R.string.license_generic_notice)) } } }
        item { Text(stringResource(R.string.today), fontWeight = FontWeight.SemiBold, fontSize = 18.sp) }
        item { Row(Modifier.appear(2), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Stat(Modifier.weight(1f), stringResource(R.string.tasks_due), dueToday.toString() + if (late > 0) " (+$late)" else "", late > 0)
            Stat(Modifier.weight(1f), stringResource(R.string.hours_today), "%.1f".format(hoursToday), false)
            Stat(Modifier.weight(1f), stringResource(R.string.open_tasks), tasks.size.toString(), false)
        } }
        items(tasks.take(5)) { t -> GlassCard(Modifier.fillMaxWidth()) { Text(t["title"]?.jsonPrimitive?.contentOrNull ?: "", fontWeight = FontWeight.Medium); t["due"]?.jsonPrimitive?.contentOrNull?.let { Text(it, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.6f)) } } }
    }
}

/** Shown only while the cloud is unreachable but the office computer answers: what colleagues on the same network logged today. */
@Composable fun LanCard(vm: AppViewModel) {
    val on by vm.lan.collectAsStateWithLifecycle(); val rows by vm.lanEntries.collectAsStateWithLifecycle(); val me by vm.user.collectAsStateWithLifecycle()
    if (!on) return
    val today = LocalDate.now().toString(); val others = rows.filter { it.workDate == today && it.userId != me?.id }
    GlassCard(Modifier.fillMaxWidth().appear(1)) {
        Text(stringResource(R.string.lan_title), fontWeight = FontWeight.SemiBold); Text(stringResource(R.string.lan_sub), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.7f))
        Text(stringResource(R.string.lan_today, others.size, others.sumOf { it.minutes } / 60.0), fontSize = 16.sp)
    }
}

@Composable fun Stat(m: Modifier, label: String, value: String, hot: Boolean) = GlassCard(m) { Text(label, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.65f)); Text(value, fontSize = 26.sp, fontWeight = FontWeight.Bold, color = if (hot) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface) }

@Composable fun LiveClock(is24: Boolean) {
    var now by remember { mutableStateOf(LocalDateTime.now()) }
    LaunchedEffect(Unit) { while (true) { now = LocalDateTime.now(); delay(1000) } }
    Text(now.format(DateTimeFormatter.ofPattern(if (is24) "HH:mm:ss" else "hh:mm:ss a")), fontSize = 40.sp, fontWeight = FontWeight.Light, letterSpacing = 2.sp)
}

@Composable fun ProjectsScreen(vm: AppViewModel) {
    val projects by vm.projects.collectAsStateWithLifecycle(); var logFor by remember { mutableStateOf<app.folio.core.Project?>(null) }
    LazyColumn(Modifier.fillMaxSize().systemBarsPadding(), contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (projects.isEmpty()) item { Text(stringResource(R.string.empty_projects)) }
        itemsIndexed(projects) { i, p -> GlassCard(Modifier.fillMaxWidth().appear(i)) {
            Text(p.name, fontWeight = FontWeight.SemiBold, fontSize = 17.sp); Text("${p.code} · ${p.status}", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.65f))
            OutlinedButton(onClick = { logFor = p }) { Icon(Icons.Outlined.Schedule, null); Spacer(Modifier.width(8.dp)); Text(stringResource(R.string.log_time)) }
        } }
    }
    logFor?.let { p -> var mins by remember { mutableStateOf("60") }; var note by remember { mutableStateOf("") }
        AlertDialog(onDismissRequest = { logFor = null }, title = { Text(p.name) }, text = { Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(mins, { mins = it.filter(Char::isDigit).take(4) }, label = { Text(stringResource(R.string.minutes)) }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
            OutlinedTextField(note, { note = it.take(200) }, label = { Text(stringResource(R.string.note)) }) } },
            confirmButton = { TextButton(enabled = (mins.toIntOrNull() ?: 0) in 1..1440, onClick = { vm.logTime(p.id, mins.toInt(), note); logFor = null }) { Text(stringResource(R.string.save)) } },
            dismissButton = { TextButton(onClick = { logFor = null }) { Text(stringResource(R.string.cancel)) } }) }
}

@Composable fun AttendanceScreen(vm: AppViewModel) {
    val st by vm.attendance.collectAsStateWithLifecycle(); val busy by vm.busy.collectAsStateWithLifecycle(); val ctx = LocalContext.current; val scope = rememberCoroutineScope()
    var pendingIn by remember { mutableStateOf<Boolean?>(null) }
    suspend fun go(inOut: Boolean) { vm.clock(inOut, currentFix(ctx)) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { r -> val x = pendingIn; pendingIn = null; if (x != null) scope.launch { go(x) } }
    val open = st?.open
    Column(Modifier.fillMaxSize().systemBarsPadding().padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        GlassCard(Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.attendance), fontWeight = FontWeight.SemiBold, fontSize = 18.sp)
            Text(if (open != null) stringResource(R.string.clocked_in_since, open.clockInAt.substring(11, 16)) else stringResource(R.string.not_clocked_in))
            if (st?.mode != "REMOTE" && !hasLocationPermission(ctx)) Text(stringResource(R.string.location_rationale), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.7f))
            Button(modifier = Modifier.fillMaxWidth().height(56.dp), enabled = !busy, onClick = {
                val wantIn = open == null
                if (st?.mode != "REMOTE" && !hasLocationPermission(ctx)) { pendingIn = wantIn; ask.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)) } else scope.launch { go(wantIn) }
            }) { Text(stringResource(if (open == null) R.string.clock_in else R.string.clock_out), fontSize = 17.sp) }
        }
    }
}

@Composable fun TasksScreen(vm: AppViewModel) {
    val tasks by vm.tasks.collectAsStateWithLifecycle(); val open = tasks.filter { it.status != "CANCELLED" }.sortedBy { it.status == "DONE" }
    LazyColumn(Modifier.fillMaxSize().systemBarsPadding(), contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (open.isEmpty()) item { Text(stringResource(R.string.empty_tasks)) }
        itemsIndexed(open) { i, t -> GlassCard(Modifier.fillMaxWidth().appear(i)) { Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) { Text(t.title, fontWeight = FontWeight.Medium, textDecoration = if (t.status == "DONE") TextDecoration.LineThrough else null); t.due?.let { Text(it, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.6f)) } }
            if (t.status == "OPEN") IconButton(onClick = { vm.completeTask(t.id) }) { Icon(Icons.Outlined.CheckCircle, null, tint = MaterialTheme.colorScheme.primary) } } } }
    }
}

@Composable fun SettingsScreen(vm: AppViewModel) {
    var lock by remember { mutableStateOf(vm.lockEnabled) }; var c24 by remember { mutableStateOf(vm.clock24) }; var confirm by remember { mutableStateOf(false) }; var pw by remember { mutableStateOf("") }; val ctx = LocalContext.current
    Column(Modifier.fillMaxSize().systemBarsPadding().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text(stringResource(R.string.settings), fontSize = 24.sp, fontWeight = FontWeight.Bold)
        GlassCard(Modifier.fillMaxWidth()) {
            Row(verticalAlignment = Alignment.CenterVertically) { Text(stringResource(R.string.app_lock), Modifier.weight(1f)); Switch(lock, { lock = it; vm.lockEnabled = it }) }
            Row(verticalAlignment = Alignment.CenterVertically) { Text(stringResource(R.string.clock_24), Modifier.weight(1f)); Switch(c24, { c24 = it; vm.clock24 = it }) }
        }
        PinSettings(vm)
        val comps by vm.companies.collectAsStateWithLifecycle(); val needCode by vm.needCode.collectAsStateWithLifecycle()
        if (comps.size > 1) GlassCard(Modifier.fillMaxWidth()) { Text(stringResource(R.string.switch_company), fontWeight = FontWeight.SemiBold)
            comps.forEach { c -> Row(verticalAlignment = Alignment.CenterVertically) { Column(Modifier.weight(1f)) { Text(c.name); Text(c.role.ifBlank { c.slug }, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.6f)) }
                if (c.current) Text(stringResource(R.string.current_company), fontSize = 12.sp, color = MaterialTheme.colorScheme.primary) else OutlinedButton(onClick = { vm.switchCompany(c.tenantId, null) }) { Text(stringResource(R.string.switch_btn)) } } } }
        needCode?.let { id -> var code by remember { mutableStateOf("") }
            AlertDialog(onDismissRequest = { vm.dismissCode() }, title = { Text(stringResource(R.string.totp)) }, text = { OutlinedTextField(code, { code = it.filter(Char::isDigit).take(6) }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword)) },
                confirmButton = { TextButton(enabled = code.length == 6, onClick = { vm.switchCompany(id, code) }) { Text(stringResource(R.string.switch_btn)) } }, dismissButton = { TextButton(onClick = { vm.dismissCode() }) { Text(stringResource(R.string.cancel)) } }) }
        SessionsCard(vm)
        GlassCard(Modifier.fillMaxWidth()) {
            TextButton(onClick = { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.SERVER_URL + "/privacy"))) }) { Text(stringResource(R.string.privacy_policy)) }
            TextButton(onClick = { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.SERVER_URL + "/terms"))) }) { Text(stringResource(R.string.terms_of_use)) }   // the pages show the newest text the platform owner published
            TextButton(onClick = { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.SERVER_URL + "/pricing"))) }) { Text(stringResource(R.string.pricing_page)) }
            OutlinedButton(onClick = { vm.signOut() }, Modifier.fillMaxWidth()) { Text(stringResource(R.string.sign_out)) }
        }
        GlassCard(Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.delete_hint), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.7f))
            OutlinedButton(onClick = { confirm = true }, Modifier.fillMaxWidth(), colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)) { Text(stringResource(R.string.delete_account)) }
        }
    }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text(stringResource(R.string.delete_account)) },
        text = { OutlinedTextField(pw, { pw = it }, label = { Text(stringResource(R.string.password)) }, singleLine = true, visualTransformation = PasswordVisualTransformation()) },
        confirmButton = { TextButton(enabled = pw.isNotBlank(), onClick = { vm.deleteAccount(pw); confirm = false; pw = "" }) { Text(stringResource(R.string.delete_account), color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text(stringResource(R.string.cancel)) } })
}

private fun fmt(minor: Long, cur: String) = "%,.2f %s".format(minor / 100.0, cur)

@Composable fun FinanceScreen(vm: AppViewModel) {
    val kpis by vm.finance.collectAsStateWithLifecycle(); val owed by vm.receivables.collectAsStateWithLifecycle(); val quotes by vm.quotes.collectAsStateWithLifecycle()
    LazyColumn(Modifier.fillMaxSize().systemBarsPadding(), contentPadding = PaddingValues(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item { Text(stringResource(R.string.finance), fontSize = 24.sp, fontWeight = FontWeight.Bold) }
        items(kpis) { k -> GlassCard(Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.this_month) + " · " + k.currency, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.65f))
            Text(fmt(k.profitMinor, k.currency), fontSize = 28.sp, fontWeight = FontWeight.Bold, color = if (k.profitMinor < 0) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
            Text(stringResource(R.string.net_profit), fontSize = 12.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) { Column { Text(stringResource(R.string.revenue), fontSize = 12.sp); Text(fmt(k.revenueMinor + k.otherIncomeMinor, k.currency)) }; Column { Text(stringResource(R.string.expenses), fontSize = 12.sp); Text(fmt(k.expensesMinor, k.currency)) } }
        } }
        items(owed.entries.toList()) { e -> GlassCard(Modifier.fillMaxWidth()) { Text(stringResource(R.string.receivables), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.65f)); Text(fmt(e.value, e.key), fontSize = 22.sp, fontWeight = FontWeight.SemiBold) } }
        item { Text(stringResource(R.string.quotes), fontWeight = FontWeight.SemiBold, fontSize = 18.sp) }
        items(quotes.take(20)) { q -> GlassCard(Modifier.fillMaxWidth()) { Text("${q.number} · ${q.clientName}", fontWeight = FontWeight.Medium); Text("${q.status} · " + fmt(q.totalMinor, q.currency), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.7f)) } }
    }
}

@Composable fun WorkspaceCard(w: Workspace) {
    GlassCard(Modifier.fillMaxWidth()) {
        if (w.maintenance) Text(stringResource(R.string.maintenance), color = MaterialTheme.colorScheme.error, fontSize = 13.sp)
        w.announcement?.let { Text(it, fontSize = 13.sp) }
        Row(verticalAlignment = Alignment.CenterVertically) { Text(w.planName ?: "-", fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f)); Text(w.state, fontSize = 12.sp, color = if (w.state == "ACTIVE") MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error) }
        LinearProgressIndicator(progress = { if (w.maxSeats > 0) (w.seatsUsed.toFloat() / w.maxSeats).coerceIn(0f, 1f) else 0f }, modifier = Modifier.fillMaxWidth())
        Text("${w.seatsUsed} / ${w.maxSeats} " + stringResource(R.string.seats) + (w.daysLeft?.let { " · $it " + stringResource(R.string.days_left) } ?: ""), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurface.copy(0.65f))
    }
}
