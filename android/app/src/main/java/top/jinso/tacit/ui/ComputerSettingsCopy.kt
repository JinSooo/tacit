package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.collectLatest
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.sync.CopySetting
import top.jinso.tacit.ui.components.GroupCard
import top.jinso.tacit.ui.components.GroupDivider
import top.jinso.tacit.ui.components.SettingsRow
import top.jinso.tacit.ui.components.TextAction

@Composable
internal fun ComputerSettingsCopyRow(
    app: TacitApp,
    section: CopySetting,
    enabled: Boolean,
    act: (suspend () -> Unit) -> Unit,
    notify: (String) -> Unit,
    onCopied: suspend () -> Unit,
) {
    val strings = uiStrings()
    var available by remember(app, section) { mutableStateOf<SyncDestination?>(null) }
    var confirm by remember(app, section) { mutableStateOf(false) }
    LaunchedEffect(app, section) {
        app.sync.settingsCopyPeers().collectLatest { peer ->
            available = null
            confirm = false
            if (peer != null && app.sync.copyableSettings(peer.destination)?.has(section) == true) {
                available = peer.destination
            }
        }
    }
    val destination = available ?: return
    GroupDivider()
    CopySettingsRow(strings.text(R.string.copy_computer_settings), enabled) { confirm = true }
    if (confirm) {
        CopySettingsDialog(strings.copyLabels(afterPairing = false), onDismiss = { confirm = false }) {
            confirm = false
            act {
                val offer = app.sync.copyableSettings(destination)
                if (offer == null || !app.sync.applyCopiedSettings(offer, section)) {
                    available = null
                } else {
                    onCopied()
                    notify(strings.text(R.string.saved))
                }
            }
        }
    }
}

private data class CopyLabels(val title: String, val message: String?, val accept: String, val dismiss: String)

private fun UiStrings.copyLabels(afterPairing: Boolean) = CopyLabels(
    title = text(if (afterPairing) R.string.copy_computer_settings_question else R.string.copy_computer_settings),
    message = if (afterPairing) null else text(R.string.copy_computer_settings_replace),
    accept = text(R.string.copy_computer_settings_use),
    dismiss = text(if (afterPairing) R.string.copy_computer_settings_skip else R.string.cancel),
)

@Composable
internal fun PairingCopySettingsDialog(onDismiss: () -> Unit, onAccept: () -> Unit) {
    CopySettingsDialog(uiStrings().copyLabels(afterPairing = true), onDismiss, onAccept)
}

@Composable
private fun CopySettingsRow(title: String, enabled: Boolean, onClick: () -> Unit) {
    SettingsRow(title, onClick = onClick.takeIf { enabled })
}

@Composable
private fun CopySettingsDialog(labels: CopyLabels, onDismiss: () -> Unit, onAccept: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(labels.title) },
        text = labels.message?.let { body -> { Text(body) } },
        confirmButton = { TextAction(labels.accept, onAccept) },
        dismissButton = { TextAction(labels.dismiss, onDismiss) },
    )
}

@Preview(name = "Pairing · Use computer settings", widthDp = 393, heightDp = 400, locale = "zh-rCN")
@Composable
internal fun PairingCopySettingsPreview() {
    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
        CopySettingsDialog(CopyLabels(
            stringResource(R.string.copy_computer_settings_question), null,
            stringResource(R.string.copy_computer_settings_use), stringResource(R.string.copy_computer_settings_skip),
        ), onDismiss = {}, onAccept = {})
    }
}

@Preview(name = "Settings · Use computer settings", widthDp = 393, locale = "zh-rCN")
@Composable
internal fun CopySettingsRowPreview() {
    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
        Box(Modifier.background(tacitColors.paper).padding(16.dp)) {
            GroupCard {
                CopySettingsRow(stringResource(R.string.copy_computer_settings), enabled = true, onClick = {})
            }
        }
    }
}
