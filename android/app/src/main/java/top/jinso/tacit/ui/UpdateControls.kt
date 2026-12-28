package top.jinso.tacit.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.*
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import top.jinso.tacit.BuildConfig
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.AppUpdate
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.UpdateCheck.Install
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.TextAction
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.SettingsGlyph

/** Keep the installed version distinct from the version offered for download. */
@Composable
internal fun SoftwareUpdateRow(modifier: Modifier, action: @Composable () -> Unit) {
    val strings = uiStrings()
    Row(modifier.fillMaxWidth().padding(vertical = 12.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        SettingsGlyph(PhIcons.ArrowsClockwise)
        FlowRow(
            Modifier.weight(1f),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(4.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.padding(end = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(strings.text(R.string.software_update), style = MaterialTheme.typography.titleSmall)
                Caption(strings.text(R.string.current_version, BuildConfig.VERSION_NAME))
            }
            action()
        }
    }
}

@Composable
internal fun UpdateControls(
    app: TacitApp, update: AppUpdate, install: Install, modifier: Modifier, home: Boolean,
) {
    val activity = LocalActivity.current ?: return
    val scope = rememberCoroutineScope()
    val visible by rememberUpdatedState(LocalContentActive.current)
    UpdateStatus(update, install, modifier, home, start = {
        if (install == Install.Failed) app.recentOperations.record(DiagnosticButton.RETRY)
        scope.launch { app.updates.startUpdate(activity) { visible } }
    }, cancel = app.updates::cancelDownload, skip = app.updates::skip)
}

@Composable
internal fun UpdateStatus(
    update: AppUpdate, install: Install, modifier: Modifier, home: Boolean,
    start: () -> Unit, cancel: () -> Unit, skip: () -> Unit,
) {
    val strings = uiStrings()
    if (!home) {
        SoftwareUpdateRow(modifier) {
            if (install == Install.Idle) {
                val label = if (update.canInstallInApp) R.string.update_to_version else R.string.download_version
                TextAction(strings.text(label, update.version), start, color = tacitColors.accent)
            }
        }
        if (install == Install.Idle) return
    }
    when (install) {
        is Install.Downloading -> DownloadProgress(
            if (install.received == 0L) strings.text(R.string.update_connecting, update.version)
            else strings.text(R.string.update_downloading, update.version),
            modifier.padding(top = 12.dp, bottom = 4.dp), install.received, install.total, cancel,
        )
        Install.Verifying, Install.Cancelling -> DownloadProgress(
            strings.text(if (install == Install.Verifying) R.string.update_verifying else R.string.download_cancelling),
            modifier.padding(vertical = 16.dp),
        )
        Install.Failed -> DownloadProblem(strings.text(R.string.update_failed), strings.text(R.string.retry), start, modifier)
        else -> FlowRow(modifier.fillMaxWidth().heightIn(min = 48.dp), itemVerticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween) {
            when (install) {
                Install.Idle -> {
                    Text(strings.text(R.string.update_available, update.version), Modifier.padding(vertical = 8.dp))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        TextAction(strings.text(R.string.skip_this_version), skip)
                        TextAction(strings.text(if (update.canInstallInApp) R.string.update_now else R.string.download),
                            start, color = tacitColors.accent)
                    }
                }
                Install.Ready, Install.NeedsPermission -> {
                    Caption(if (install == Install.Ready) strings.text(R.string.update_ready, update.version)
                        else strings.text(R.string.allow_unknown_install),
                        Modifier.padding(vertical = 8.dp))
                    TextAction(strings.text(R.string.install_update), start, color = tacitColors.accent)
                }
                else -> Unit
            }
        }
    }
}
