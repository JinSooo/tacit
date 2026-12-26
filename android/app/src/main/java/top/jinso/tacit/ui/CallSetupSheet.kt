package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.SecureFlagPolicy
import top.jinso.tacit.R
import top.jinso.tacit.audio.TrialStage
import top.jinso.tacit.ui.components.*

internal enum class CallSetup {
    Wifi, Pair, Paired, Connect, Ready, ManualPair, ManualConnect, Recorder, Notifications, NoApps, AppsChanged,
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable internal fun CallSetupSheet(
    step: CallSetup, stage: TrialStage, busy: Boolean, onDismiss: () -> Unit, onGuide: () -> Unit,
    onSettings: (split: Boolean) -> Unit, onNotifications: () -> Unit, onCode: () -> Unit, onPair: (Int?, String) -> Unit,
    onRetry: (Int?) -> Unit, changeStep: (CallSetup) -> Unit, onWifi: () -> Unit,
) {
    val strings = uiStrings()
    val input = step == CallSetup.ManualPair || step == CallSetup.ManualConnect
    val title = when (step) {
        CallSetup.Wifi -> R.string.trial_wifi_title
        CallSetup.Pair -> if (stage == TrialStage.PairFailed) R.string.trial_pair_again else R.string.trial_setup_title
        CallSetup.Paired -> R.string.trial_paired_title
        CallSetup.Connect -> if (stage == TrialStage.PortNeeded) R.string.trial_wireless_needed else R.string.trial_connect_failed
        CallSetup.Ready -> R.string.call_trial_waiting
        CallSetup.ManualPair -> R.string.trial_notice_title
        CallSetup.ManualConnect -> R.string.trial_manual_connection
        CallSetup.Recorder -> R.string.trial_recorder_title
        CallSetup.Notifications -> R.string.trial_notifications_title
        CallSetup.NoApps -> R.string.trial_no_apps
        CallSetup.AppsChanged -> R.string.trial_apps_changed
    }
    // The public instructions contain no credentials. Give entry its own secure window
    // before creating either field, including when switching from automatic discovery.
    key(input) {
        ModalBottomSheet(
            onDismissRequest = onDismiss,
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            properties = ModalBottomSheetProperties(securePolicy =
                if (input) SecureFlagPolicy.SecureOn else SecureFlagPolicy.Inherit),
            shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp),
            containerColor = tacitColors.paper,
            contentColor = tacitColors.ink,
            dragHandle = { BottomSheetDefaults.DragHandle(color = tacitColors.faint) },
        ) {
            Column(Modifier.fillMaxWidth().navigationBarsPadding().imePadding()
                .verticalScroll(key(step) { rememberScrollState() }).padding(start = 20.dp, end = 20.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(strings.text(title), Modifier.weight(1f).semantics { heading() },
                        style = MaterialTheme.typography.titleLarge.copy(lineBreak = LineBreak.Heading))
                    IconButton(onDismiss) {
                        Icon(PhIcons.Close, strings.text(if (step == CallSetup.Ready) R.string.close else R.string.cancel),
                            Modifier.size(20.dp), tint = tacitColors.muted)
                    }
                }
                when (step) {
                    CallSetup.Wifi -> {
                        var retried by remember { mutableStateOf(false) }
                        Text(strings.text(R.string.trial_wifi_needed))
                        if (retried && !busy) Caption(strings.text(R.string.trial_no_wifi), color = tacitColors.attention)
                        PrimaryButton(strings.text(R.string.trial_wifi_settings), onWifi, modifier = Modifier.fillMaxWidth())
                        TextAction(strings.text(R.string.trial_wifi_continue), {
                            if (!busy) {
                                retried = true
                                onRetry(null)
                            }
                        })
                    }
                    CallSetup.Pair -> {
                        if (stage == TrialStage.PairFailed) Caption(strings.text(R.string.trial_pair_failed),
                            color = tacitColors.attention)
                        SetupStep(1, R.string.trial_wifi_title, R.string.trial_wifi_step)
                        SetupStep(2, R.string.trial_code_title, R.string.trial_pair_hint)
                        SetupStep(3, R.string.trial_return_title, R.string.trial_return_step)
                        Caption(strings.text(R.string.trial_access))
                        PrimaryButton(strings.text(R.string.trial_pair_by_notice), onCode, enabled = !busy,
                            modifier = Modifier.fillMaxWidth())
                        TextAction(strings.text(R.string.trial_split_pair), { changeStep(CallSetup.ManualPair) },
                            color = tacitColors.accent)
                    }
                    CallSetup.Paired -> {
                        Text(strings.text(R.string.trial_paired_hint))
                        PrimaryButton(strings.text(R.string.trial_enable), { onRetry(null) },
                            enabled = !busy, modifier = Modifier.fillMaxWidth())
                    }
                    CallSetup.Connect -> {
                        SetupStep(1, R.string.trial_wifi_title, R.string.trial_wifi_step)
                        SetupStep(2, R.string.trial_return_title, R.string.trial_reconnect_step)
                        if (stage == TrialStage.ConnectionFailed) Caption(strings.text(R.string.trial_check_pairing))
                        PrimaryButton(strings.text(R.string.trial_developer_options), { onSettings(false) },
                            modifier = Modifier.fillMaxWidth())
                        TextAction(strings.text(R.string.trial_retry_enable), { if (!busy) onRetry(null) })
                    }
                    CallSetup.Ready -> {
                        SetupStep(1, R.string.trial_call_title, R.string.trial_call_step)
                        SetupStep(2, R.string.trial_review_title, R.string.trial_review_step)
                        Caption(strings.text(R.string.trial_mute_hint))
                        PrimaryButton(strings.text(R.string.trial_done), onDismiss, modifier = Modifier.fillMaxWidth())
                    }
                    CallSetup.ManualPair, CallSetup.ManualConnect -> {
                        val pairing = step == CallSetup.ManualPair
                        if (pairing) {
                            Text(strings.text(R.string.trial_manual_hint))
                            TextAction(strings.text(R.string.trial_open_split), { onSettings(true) },
                                color = tacitColors.accent)
                        }
                        ManualEntry(pairing, stage == TrialStage.PairPortNeeded, busy, onPair, onRetry)
                    }
                    CallSetup.Notifications -> {
                        Text(strings.text(R.string.trial_need_notification))
                        PrimaryButton(strings.text(R.string.go_to_system_settings), onNotifications,
                            modifier = Modifier.fillMaxWidth())
                    }
                    CallSetup.Recorder, CallSetup.NoApps, CallSetup.AppsChanged -> {
                        val instruction = when (step) {
                            CallSetup.NoApps -> R.string.trial_no_apps_hint
                            CallSetup.AppsChanged -> R.string.trial_need_apps
                            else -> R.string.trial_need_recorder
                        }
                        Text(strings.text(instruction))
                        PrimaryButton(strings.text(R.string.trial_back_to_settings), onDismiss, modifier = Modifier.fillMaxWidth())
                    }
                }
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                    if (step == CallSetup.Connect)
                        TextAction(strings.text(R.string.trial_manual_connection), { changeStep(CallSetup.ManualConnect) })
                    if (step == CallSetup.ManualConnect || step == CallSetup.Connect && stage == TrialStage.ConnectionFailed)
                        TextAction(strings.text(R.string.trial_pair_again), { changeStep(CallSetup.Pair) })
                    if (step == CallSetup.ManualPair && stage == TrialStage.PairPortNeeded)
                        TextAction(strings.text(R.string.trial_pair_by_notice), onCode)
                    TextAction(strings.text(R.string.trial_guide), onGuide, color = tacitColors.accent)
                }
            }
        }
    }
}

@Composable private fun SetupStep(number: Int, heading: Int, instruction: Int) {
    val strings = uiStrings()
    Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.sizeIn(minWidth = 26.dp, minHeight = 26.dp)
            .background(tacitColors.accent.copy(alpha = .10f), CircleShape),
            contentAlignment = Alignment.Center) {
            Text(number.toString(), color = tacitColors.accent, style = MaterialTheme.typography.labelLarge)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(strings.text(heading), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            Text(strings.text(instruction), color = tacitColors.muted,
                style = MaterialTheme.typography.bodyMedium.copy(lineBreak = LineBreak.Heading))
        }
    }
}

@Composable private fun ManualEntry(pairing: Boolean, needsPairPort: Boolean, busy: Boolean,
    onPair: (Int?, String) -> Unit, onRetry: (Int?) -> Unit) {
    val strings = uiStrings()
    // Never put the port or the six digits in saved instance state.
    var port by remember(pairing) { mutableStateOf("") }
    var digits by remember(pairing) { mutableStateOf("") }
    val number = port.toIntOrNull()?.takeIf { it in 1024..65535 }
    if (!pairing || needsPairPort) {
        Text(strings.text(if (pairing) R.string.trial_manual_port_hint else R.string.trial_port_needed))
        NumberField(strings.text(if (pairing) R.string.trial_pair_port else R.string.trial_connect_port),
            port, 5, false) { port = it }
    }
    if (pairing) NumberField(strings.text(R.string.trial_code), digits, 6, true) { digits = it }
    PrimaryButton(strings.text(if (pairing) R.string.trial_pair else R.string.retry),
        onClick = { if (pairing) onPair(number, digits) else onRetry(number) },
        enabled = !busy && if (pairing) (!needsPairPort || number != null) && digits.length == 6
            else port.isEmpty() || number != null,
        modifier = Modifier.fillMaxWidth())
}

@Composable private fun NumberField(label: String, value: String, limit: Int, secret: Boolean, update: (String) -> Unit) {
    OutlinedTextField(value, { text -> if (text.length <= limit && text.all { it in '0'..'9' }) update(text) },
        label = { Text(label) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        keyboardOptions = KeyboardOptions(keyboardType = if (secret) KeyboardType.NumberPassword else KeyboardType.Number),
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None)
}
