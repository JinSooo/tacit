package top.jinso.tacit.ui

import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.audio.CallApp
import top.jinso.tacit.audio.CallApps
import top.jinso.tacit.audio.CallRestore
import top.jinso.tacit.audio.CallTrial
import top.jinso.tacit.audio.PhoneTrial
import top.jinso.tacit.audio.TrialStage
import top.jinso.tacit.audio.localWifiConnected
import top.jinso.tacit.audio.message
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.ui.components.*
import top.jinso.tacit.ui.onboarding.SystemPage
import top.jinso.tacit.ui.onboarding.openSystemPage

@Composable internal fun callTrialWarning(): String? {
    val reminder = CallTrial.reminder ?: return null
    if (!reminder.needed.collectAsState().value) return null
    val recovery by reminder.recovery.collectAsState()
    return uiStrings().text(recovery?.message() ?: R.string.trial_interruption)
}

@Composable internal fun CallTrialSettings(notify: (String) -> Unit) {
    if (Build.VERSION.SDK_INT < 34) return
    val context = LocalContext.current
    val strings = uiStrings()
    val handler = LocalUriHandler.current
    val guide = if (uiFormat().lang == AppLang.EN) "en/docs/android-and-sync/#record-calls-and-meetings"
        else "zh/docs/android-and-sync/#自动录制通话和会议"
    val stage by PhoneTrial.window.state.collectAsState()
    CallRecordingRow(stage, PhoneTrial.paired(context),
        recovery = CallTrial.reminder?.recovery?.collectAsState()?.value,
        installed = { withContext(Dispatchers.IO) { CallApps.installed(context) } },
        requirement = { CallTrial.recordingRequirement(context) },
        onRequestCode = { PhoneTrial.requestCode(context) },
        onPair = { port, code -> PhoneTrial.pair(context, port, code) },
        onEnable = { port, apps -> PhoneTrial.enable(context, port, apps) },
        onCancel = { CallTrial.cancel() },
        onRetryRecovery = CallTrial::onResume,
        onReplacePairing = CallTrial::replaceFailedPairing,
        onDismissPairing = PhoneTrial.window::dismissPairingResult,
        onDismissReminder = if (callTrialWarning() != null) CallTrial::dismissReminder else null,
        onSwitchFromNotice = PhoneTrial.window::switchToManualPairing,
        onSettings = { split ->
            val intent = Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
            if (split) intent.addFlags(Intent.FLAG_ACTIVITY_LAUNCH_ADJACENT or Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(intent) }
                .onFailure { notify(strings.text(R.string.trial_open_manually)) }
        },
        onNotifications = { openSystemPage(context, SystemPage.NOTIFICATIONS, notify) },
        onPermissions = { openSystemPage(context, SystemPage.APP, notify) },
        wifiConnected = { localWifiConnected(context) },
        onWifi = {
            runCatching { context.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) }
                .onFailure { notify(strings.text(R.string.trial_wifi_title)) }
        },
        onGuide = {
            runCatching { handler.openUri("https://tacit.jinso.top/$guide") }
                .onFailure { notify(strings.text(R.string.operation_failed)) }
        },
    )
    GroupDivider()
}

private fun TrialStage.guide() = when (this) {
    TrialStage.Paired -> CallSetup.Paired
    TrialStage.PairFailed -> CallSetup.Pair
    TrialStage.PairPortNeeded, TrialStage.ManualPair -> CallSetup.ManualPair
    TrialStage.PortNeeded, TrialStage.ConnectionFailed -> CallSetup.Connect
    TrialStage.RecorderNeeded -> CallSetup.Recorder
    TrialStage.NotificationNeeded -> CallSetup.Notifications
    TrialStage.AppsNeeded -> CallSetup.AppsChanged
    else -> null
}

/** A saved choice remains switchable while offline. The hint distinguishes it from a live session. */
@Composable internal fun CallRecordingRow(
    stage: TrialStage, paired: Boolean, installed: suspend () -> List<CallApp>,
    onRequestCode: () -> Boolean, onPair: (Int?, String) -> Unit, onEnable: (Int?, List<CallApp>) -> Unit,
    onCancel: () -> Unit, onSettings: (split: Boolean) -> Unit, onNotifications: () -> Unit, onGuide: () -> Unit,
    onSwitchFromNotice: () -> Unit, onRetryRecovery: () -> Unit, onReplacePairing: () -> Boolean,
    requirement: () -> TrialStage?, onDismissReminder: (() -> Unit)? = null,
    wifiConnected: () -> Boolean = { true }, onWifi: () -> Unit = {},
    onDismissPairing: (TrialStage) -> Unit = {},
    recovery: CallRestore? = null, onPermissions: () -> Unit = {},
) {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    var checking by remember { mutableStateOf(false) }
    var setup by rememberSaveable {
        // A pairing-result notification can open a new activity rather than resume the original sheet.
        mutableStateOf(if (recovery == null && stage in setOf(TrialStage.Paired, TrialStage.PairPortNeeded, TrialStage.ManualPair,
                TrialStage.PairFailed)) stage.guide() else null)
    }
    val live = stage == TrialStage.Waiting || stage == TrialStage.Recording
    val on = recovery != null || live
    val pending = stage == TrialStage.EnterCode || stage == TrialStage.Pairing || stage == TrialStage.Connecting
    val interrupted = onDismissReminder != null && !on && !pending
    var previous by rememberSaveable { mutableStateOf(stage) }
    var manual by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(stage, recovery) {
        if (recovery != null) {
            // Returning from split-screen Settings may trigger an automatic retry.
            // Keep the form during the retry, and close it if the saved connection succeeds.
            val repairing = setup == CallSetup.Pair || setup == CallSetup.ManualPair
            if (live || !repairing || recovery !in setOf(CallRestore.Pair, CallRestore.Connection, CallRestore.Connecting))
                setup = null
            manual = false
            previous = stage
            return@LaunchedEffect
        }
        if (stage != previous) {
            // Automatic recovery and hang-ups also return to Waiting. Neither needs a guide.
            setup = if (stage == TrialStage.Waiting && manual) CallSetup.Ready else stage.guide()
            if (stage != TrialStage.Connecting) manual = false
            previous = stage
        }
    }

    fun start(port: Int? = null) {
        if (checking || on || pending) return
        checking = true
        scope.launch {
            try {
                // Recheck after system settings, even when this phone was already paired.
                val apps = installed()
                val missing = if (apps.isEmpty()) CallSetup.NoApps else requirement()?.guide()
                setup = when {
                    missing != null -> missing
                    port == null && !wifiConnected() -> CallSetup.Wifi
                    !paired || stage == TrialStage.PairFailed -> when (stage) {
                        TrialStage.PairPortNeeded, TrialStage.ManualPair -> CallSetup.ManualPair
                        else -> CallSetup.Pair
                    }
                    else -> {
                        manual = true
                        onEnable(port, apps)
                        null
                    }
                }
            } finally { checking = false }
        }
    }

    val hint = recovery?.message() ?: when (stage) {
        TrialStage.EnterCode -> R.string.trial_waiting_code
        TrialStage.Pairing -> R.string.trial_pairing
        TrialStage.Connecting -> R.string.trial_connecting
        TrialStage.StartNotSaved -> R.string.trial_start_not_saved
        else -> R.string.trial_purpose
    }
    val accent = tacitColors.accent
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
        .toggleable(value = on, role = Role.Switch, enabled = !checking) {
            if (on || pending) onCancel() else start()
        }.padding(horizontal = GroupTextInset, vertical = 4.dp),
        Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            Text(strings.text(R.string.trial_title), style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.Medium)
            if (!interrupted) Text(strings.text(hint),
                color = if (recovery != null || stage == TrialStage.StartNotSaved) tacitColors.attention else tacitColors.muted,
                style = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading))
        }
        Switch(on, null, enabled = !checking,
            colors = SwitchDefaults.colors(checkedTrackColor = accent, checkedThumbColor = tacitColors.paper))
    }
    val help = when (recovery) {
        CallRestore.Wifi -> R.string.trial_wifi_settings to onWifi
        CallRestore.Wireless -> R.string.trial_developer_options to { onSettings(false) }
        CallRestore.Notifications -> R.string.go_to_system_settings to onNotifications
        CallRestore.Microphone -> R.string.go_to_system_settings to onPermissions
        CallRestore.Connection -> R.string.retry to onRetryRecovery
        null -> if (stage == TrialStage.EnterCode) R.string.trial_split_pair to onSwitchFromNotice else null
        else -> null
    }
    val canRepair = recovery == CallRestore.Pair || recovery == CallRestore.Connection
    if (help != null || canRepair) {
        FlowRow(Modifier.padding(horizontal = GroupTextInset)) {
            if (help != null) TextAction(strings.text(help.first), help.second)
            if (canRepair) TextAction(strings.text(R.string.trial_pair_again), { setup = CallSetup.Pair })
        }
    }
    if (interrupted) {
        // A link inside a switch would share the switch's touch target.
        Text(buildAnnotatedString {
            append(strings.text(R.string.trial_interrupted_status))
            append(" ")
            withLink(LinkAnnotation.Clickable("dismiss", TextLinkStyles(style = SpanStyle(color = accent))) {
                onDismissReminder()
            }) { append(strings.text(R.string.trial_dismiss_reminder)) }
        }, Modifier.padding(start = GroupTextInset, end = GroupTextInset, bottom = GroupTextInset),
            style = MaterialTheme.typography.bodySmall, color = tacitColors.attention)
    }
    setup?.let { step ->
        fun beginPairing(): Boolean = if (recovery == null) !pending && !on else canRepair && onReplacePairing()
        CallSetupSheet(step, stage, checking || pending || recovery == CallRestore.Connecting,
            onDismiss = { setup = null; if (recovery == null) onDismissPairing(stage) }, onGuide = onGuide,
            onSettings = onSettings, onWifi = onWifi,
            onNotifications = { setup = null; onNotifications() },
            onCode = {
                if (beginPairing()) {
                    if (onRequestCode()) { setup = null; onSettings(false) } else setup = CallSetup.ManualPair
                }
            },
            onPair = { port, code ->
                if (beginPairing()) { setup = null; onPair(port, code) }
            },
            onRetry = { start(it) }, changeStep = { setup = it })
    }
}
