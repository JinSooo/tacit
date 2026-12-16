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
import top.jinso.tacit.audio.CallTrial
import top.jinso.tacit.audio.PhoneTrial
import top.jinso.tacit.audio.TrialStage
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.ui.components.*
import top.jinso.tacit.ui.onboarding.SystemPage
import top.jinso.tacit.ui.onboarding.openSystemPage

@Composable internal fun callTrialWarning(): String? {
    val reminder = CallTrial.reminder ?: return null
    return if (reminder.needed.collectAsState().value) uiStrings().text(R.string.trial_interruption) else null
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
        installed = { withContext(Dispatchers.IO) { CallApps.installed(context) } },
        requirement = { CallTrial.recordingRequirement(context) },
        onRequestCode = { PhoneTrial.requestCode(context) },
        onPair = { port, code -> PhoneTrial.pair(context, port, code) },
        onEnable = { port, apps -> PhoneTrial.enable(context, port, apps) },
        onCancel = { PhoneTrial.window.cancel() },
        onDismissReminder = if (callTrialWarning() != null) CallTrial::dismissReminder else null,
        onSettings = {
            runCatching { context.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)) }
                .onFailure { notify(strings.text(R.string.trial_open_manually)) }
        },
        onNotifications = { openSystemPage(context, SystemPage.NOTIFICATIONS, notify) },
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
    TrialStage.PairPortNeeded, TrialStage.CodeNoticeFailed -> CallSetup.ManualPair
    TrialStage.PortNeeded, TrialStage.ConnectionFailed -> CallSetup.Connect
    TrialStage.RecorderNeeded -> CallSetup.Recorder
    TrialStage.NotificationNeeded -> CallSetup.Notifications
    TrialStage.AppsNeeded -> CallSetup.AppsChanged
    else -> null
}

/** Only a live session checks the switch. Returning from Android settings never grants a start. */
@Composable internal fun CallRecordingRow(
    stage: TrialStage, paired: Boolean, installed: suspend () -> List<CallApp>,
    onRequestCode: () -> Boolean, onPair: (Int, String) -> Unit, onEnable: (Int?, List<CallApp>) -> Unit,
    onCancel: () -> Unit, onSettings: () -> Unit, onNotifications: () -> Unit, onGuide: () -> Unit,
    requirement: () -> TrialStage?, onDismissReminder: (() -> Unit)? = null,
) {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    var checking by remember { mutableStateOf(false) }
    var setup by rememberSaveable { mutableStateOf<CallSetup?>(null) }
    val on = stage == TrialStage.Waiting || stage == TrialStage.Recording
    val pending = stage == TrialStage.EnterCode || stage == TrialStage.Pairing || stage == TrialStage.Connecting
    val interrupted = onDismissReminder != null && !on && !pending
    var previous by rememberSaveable { mutableStateOf(stage) }
    LaunchedEffect(stage) {
        if (stage != previous) {
            // A normal hang-up also returns to Waiting. Never reopen the guide after each call.
            setup = if (stage == TrialStage.Waiting && previous != TrialStage.Recording) CallSetup.Ready
                else stage.guide()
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
                    !paired || stage == TrialStage.PairFailed -> when (stage) {
                        TrialStage.PairPortNeeded, TrialStage.CodeNoticeFailed -> CallSetup.ManualPair
                        else -> CallSetup.Pair
                    }
                    else -> {
                        onEnable(port, apps)
                        null
                    }
                }
            } finally { checking = false }
        }
    }

    val hint = when (stage) {
        TrialStage.EnterCode -> R.string.trial_waiting_code
        TrialStage.Pairing -> R.string.trial_pairing
        TrialStage.Connecting -> R.string.trial_connecting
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
            if (!interrupted) Text(strings.text(hint), color = tacitColors.muted,
                style = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading))
        }
        Switch(on, null, enabled = !checking,
            colors = SwitchDefaults.colors(checkedTrackColor = accent, checkedThumbColor = tacitColors.paper))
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
        CallSetupSheet(step, stage, checking, onDismiss = { setup = null }, onGuide = onGuide,
            onSettings = { setup = null; onSettings() },
            onNotifications = { setup = null; onNotifications() },
            onCode = { if (onRequestCode()) { setup = null; onSettings() } else setup = CallSetup.ManualPair },
            onPair = { port, code -> setup = null; onPair(port, code) },
            onRetry = { start(it) }, changeStep = { setup = it })
    }
}
