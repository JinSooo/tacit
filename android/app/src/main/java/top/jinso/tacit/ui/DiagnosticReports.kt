package top.jinso.tacit.ui

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import top.jinso.tacit.BuildConfig
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.DIAGNOSTIC_ISSUE_HOST
import top.jinso.tacit.data.DIAGNOSTIC_ISSUE_PATH
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.DiagnosticCategory
import top.jinso.tacit.data.DiagnosticRecovery
import top.jinso.tacit.data.DiagnosticShare
import top.jinso.tacit.data.MicrophoneFailure
import top.jinso.tacit.data.RecentObservation
import top.jinso.tacit.data.RecentOperationsSnapshot
import top.jinso.tacit.data.RecordingObservation
import top.jinso.tacit.data.SyncObservation
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.ProgressLine
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.SettingsRow
import top.jinso.tacit.ui.components.SettingsEmpty
import top.jinso.tacit.ui.components.TextAction
import top.jinso.tacit.ui.components.GroupCard
import top.jinso.tacit.ui.components.GroupDivider
import top.jinso.tacit.ui.components.GroupNote
import top.jinso.tacit.data.RecentOperation
import androidx.compose.foundation.layout.padding

@Composable
internal fun rememberDiagnosticReport(app: TacitApp, category: DiagnosticCategory): () -> Unit {
    val format = uiFormat()
    val scope = rememberCoroutineScope()
    var preview by remember(category) { mutableStateOf<DiagnosticShare?>(null) }
    var loading by remember(category) { mutableStateOf(false) }
    preview?.let { ReportPreview(app, it) { preview = null } }
    return {
        if (!loading) {
            app.recentOperations.record(DiagnosticButton.REPORT_OPEN)
            loading = true
            scope.launch {
                try {
                    preview = share(category, app.recentOperations.preview(),
                        DiagnosticRecovery.UNRESOLVED, format.lang == AppLang.ZH)
                } finally {
                    loading = false
                }
            }
        }
    }
}

@Composable
internal fun ReportAction(open: () -> Unit) =
    TextAction(uiStrings().text(R.string.diagnostic_report), open)

/** Neighbouring events of the same kind read as one line with a count; the newest time is the one shown. */
internal data class RecentOperationGroup(val latest: RecentOperation, val count: Int)

internal fun groupRecentOperations(events: List<RecentOperation>): List<RecentOperationGroup> {
    val groups = mutableListOf<RecentOperationGroup>()
    for (event in events) {
        val last = groups.lastOrNull()
        if (last != null && last.latest.observation == event.observation) {
            val newer = if (event.at > last.latest.at) event else last.latest
            groups[groups.lastIndex] = RecentOperationGroup(newer, last.count + 1)
        } else groups += RecentOperationGroup(event, 1)
    }
    return groups
}

@Composable
internal fun RecentOperationsRow(open: () -> Unit) =
    SettingsRow(uiStrings().text(R.string.diagnostic_history), icon = PhIcons.ClockCounterClockwise, onClick = open)

/** 近期操作 as an ordinary settings page: what happened, newest first, with a report beside what went wrong. */
@Composable
internal fun RecentOperationsPage(app: TacitApp) {
    val strings = uiStrings()
    val format = uiFormat()
    var report by remember { mutableStateOf<DiagnosticShare?>(null) }
    val shown by produceState<RecentOperationsSnapshot?>(null, app) { value = app.recentOperations.preview() }
    val snapshot = shown
    if (snapshot == null) {
        ProgressLine()
        return
    }
    val range = strings.text(R.string.diagnostic_history_range, format.dateAndClock(snapshot.from), format.dateAndClock(snapshot.now))
    val groups = remember(snapshot) { groupRecentOperations(snapshot.events) }
    if (groups.isEmpty() && !snapshot.incomplete) {
        SettingsEmpty(PhIcons.ClockCounterClockwise, strings.text(R.string.diagnostic_history_empty), range)
    } else {
        GroupNote(range)
        if (snapshot.incomplete) GroupNote(strings.text(R.string.diagnostic_history_gap), color = tacitColors.attention)
    }
    if (groups.isNotEmpty()) GroupCard {
        groups.forEachIndexed { index, group ->
            if (index > 0) GroupDivider()
            val event = group.latest
            val label = strings.text(observationLabel(event.observation))
            val time = strings.text(R.string.date_and_time, format.calendarDate(event.at, year = false), format.clock(event.at, seconds = true))
            val category = when (event.observation) {
                is MicrophoneFailure -> DiagnosticCategory.RECORDING_READ
                SyncObservation.FAILED, SyncObservation.REVOKED -> DiagnosticCategory.SYNC
                else -> null
            }
            SettingsRow(
                if (group.count > 1) strings.quantity(R.plurals.diagnostic_repeated, group.count, label, countLabel(group.count)) else label,
                status = time,
                trailing = if (category != null) {{
                    TextAction(strings.text(R.string.diagnostic_report), {
                        app.recentOperations.record(DiagnosticButton.REPORT_OPEN)
                        val recovered = category == DiagnosticCategory.RECORDING_READ && snapshot.events.any {
                            it.at > event.at && it.observation == RecordingObservation.STARTED
                        }
                        val recovery = if (recovered) DiagnosticRecovery.RECOVERED else DiagnosticRecovery.UNKNOWN
                        report = share(category, snapshot, recovery, format.lang == AppLang.ZH, at = event.at)
                    }, color = tacitColors.accent)
                }} else null,
            )
        }
    }
    report?.let { ReportPreview(app, it) { report = null } }
}

private fun share(
    category: DiagnosticCategory, snapshot: RecentOperationsSnapshot, recovery: DiagnosticRecovery, chinese: Boolean,
    at: Long = snapshot.now,
) = DiagnosticShare.make(category, BuildConfig.VERSION_NAME, android.os.Build.VERSION.RELEASE, snapshot, recovery, chinese, at)

@Composable
private fun ReportPreview(app: TacitApp, share: DiagnosticShare, dismiss: () -> Unit) {
    val strings = uiStrings()
    val context = LocalContext.current
    var couldNotOpen by remember(share) { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(share.title) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SelectionContainer { Text(share.body) }
                Caption(strings.text(R.string.diagnostic_public_notice))
                if (couldNotOpen) Caption(strings.text(R.string.diagnostic_browser_unavailable), color = tacitColors.attention)
            }
        },
        confirmButton = {
            val open = share.encodedQuery
            if (open != null && !couldNotOpen) TextAction(strings.text(R.string.diagnostic_github), {
                app.recentOperations.record(DiagnosticButton.REPORT_GITHUB)
                try {
                    context.startActivity(Intent(Intent.ACTION_VIEW, diagnosticIssueUri(open)).addCategory(Intent.CATEGORY_BROWSABLE))
                    dismiss()
                } catch (_: ActivityNotFoundException) {
                    couldNotOpen = true
                } catch (_: SecurityException) {
                    couldNotOpen = true
                }
            }, color = tacitColors.accent)
        },
        dismissButton = {
            TextAction(strings.text(R.string.diagnostic_copy), {
                app.recentOperations.record(DiagnosticButton.REPORT_COPY)
                context.getSystemService(ClipboardManager::class.java)
                    .setPrimaryClip(ClipData.newPlainText(strings.text(R.string.diagnostic_report), share.text))
                dismiss()
            })
        },
    )
}

internal fun diagnosticIssueUri(encodedQuery: String): Uri = Uri.Builder()
    .scheme("https").authority(DIAGNOSTIC_ISSUE_HOST).path(DIAGNOSTIC_ISSUE_PATH).encodedQuery(encodedQuery).build()

internal fun observationLabel(value: RecentObservation): Int = when (value) {
    RecordingObservation.STARTED -> R.string.diagnostic_recording_started
    RecordingObservation.STOPPED -> R.string.diagnostic_recording_stopped
    RecordingObservation.SYSTEM_MUTED -> R.string.recording_notification_mic_busy
    RecordingObservation.RESUMED -> R.string.diagnostic_recording_resumed
    MicrophoneFailure.READ_FAILED -> R.string.diagnostic_recording_read_failed
    MicrophoneFailure.DEVICE_LOST -> R.string.diagnostic_recording_device_lost
    MicrophoneFailure.PERMISSION -> R.string.recording_mic_revoked
    MicrophoneFailure.UNKNOWN -> R.string.diagnostic_recording_read_unknown
    SyncObservation.SUCCEEDED -> R.string.diagnostic_sync_succeeded
    SyncObservation.WAITING -> R.string.sync_relay_waiting
    SyncObservation.SKIPPED -> R.string.diagnostic_sync_skipped
    SyncObservation.REVOKED -> R.string.mac_removed
    SyncObservation.FAILED -> R.string.diagnostic_sync_failed
    DiagnosticButton.CAPTURE_PAUSE -> R.string.diagnostic_recording_pause_button
    DiagnosticButton.CAPTURE_RESUME -> R.string.diagnostic_recording_resume_button
    DiagnosticButton.SUMMARY_RUN -> R.string.organize_now
    // Opening a dialog is not doing what it offers: say it was opened, or the list reads as if audio was deleted.
    DiagnosticButton.RECENT_DELETE_OPEN -> R.string.diagnostic_opened_recent_delete
    DiagnosticButton.RECENT_DELETE_CONFIRM -> R.string.diagnostic_confirm_recent_delete
    DiagnosticButton.SEGMENT_REWRITE_OPEN -> R.string.diagnostic_opened_rewrite
    DiagnosticButton.SEGMENT_REWRITE_CONFIRM -> R.string.diagnostic_confirm_rewrite
    DiagnosticButton.SEGMENT_DELETE_OPEN -> R.string.diagnostic_opened_segment_delete
    DiagnosticButton.SEGMENT_DELETE_CONFIRM -> R.string.diagnostic_confirm_segment_delete
    DiagnosticButton.RETRY -> R.string.retry
    DiagnosticButton.DEVICE_PAIR -> R.string.pair_attempt
    DiagnosticButton.DEVICE_DISCONNECT -> R.string.disconnect
    DiagnosticButton.MODEL_TEST -> R.string.test_connection
    DiagnosticButton.UPDATE_CHECK -> R.string.check_for_updates
    DiagnosticButton.REPORT_OPEN -> R.string.diagnostic_opened_report
    DiagnosticButton.REPORT_GITHUB -> R.string.diagnostic_github
    DiagnosticButton.REPORT_COPY -> R.string.diagnostic_copy
}
