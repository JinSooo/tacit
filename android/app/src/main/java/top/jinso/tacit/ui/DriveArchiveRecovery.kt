package top.jinso.tacit.ui

import android.content.ContentResolver
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import java.time.YearMonth
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.backup.*
import top.jinso.tacit.ui.components.*

private class SelectedFolder(val uri: Uri, val catalog: ArchiveSelection)

@Composable
internal fun ArchiveRecovery(service: PhoneBackupService, notify: (String) -> Unit, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    val resolver = LocalContext.current.contentResolver
    val s = uiStrings()
    // No saved state or persisted URI grant. A late result from either
    // picker must still match the in-memory selection and the pinned index.
    var secret by remember { mutableStateOf("") }
    var folder by remember { mutableStateOf<SelectedFolder?>(null) }
    var chosen by remember { mutableStateOf<PhonePoint?>(null) }
    var checked by remember { mutableStateOf<ArchiveInspection?>(null) }
    var choosingAudio by remember { mutableStateOf(false) }
    var requested by remember { mutableStateOf<PhoneAudioSelection?>(null) }
    var state by remember { mutableStateOf<FileTransfer>(FileTransfer.Idle) }
    var problem by remember { mutableStateOf<Int?>(null) }

    fun start(action: FileAction, work: suspend (String) -> Unit) {
        if (state != FileTransfer.Idle) return
        val key = secret.trim()
        problem = null
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            state = FileTransfer.Running(action, checkNotNull(coroutineContext[Job]))
            try {
                work(key)
            } catch (cancel: CancellationException) {
                if (cancel.suppressed.any { it is IncompleteDocument }) notify(s.text(R.string.phone_archive_cleanup_failed))
                throw cancel
            } catch (error: Exception) {
                val issue = error.cloudIssue()
                if (issue == CloudIssue.CHANGED || issue == CloudIssue.ACCESS) {
                    folder = null
                    chosen = null
                    checked = null
                }
                problem = when {
                    error.suppressed.any { it is IncompleteDocument } -> R.string.phone_archive_cleanup_failed
                    issue == CloudIssue.CHANGED -> R.string.archive_restricted
                    issue == CloudIssue.INVALID || issue == CloudIssue.MISSING -> R.string.archive_bad_folder
                    issue == CloudIssue.OFFLINE || issue == CloudIssue.ACCESS -> R.string.phone_file_input
                    else -> action.failure(error)
                }
            } finally { state = FileTransfer.Idle }
        }
    }

    fun pick(action: FileAction, launch: () -> Unit) {
        if (state != FileTransfer.Idle) return
        state = FileTransfer.Picking(action)
        problem = null
        try { launch() } catch (_: RuntimeException) {
            state = FileTransfer.Idle
            requested = null
            problem = R.string.phone_file_picker_failed
        }
    }

    fun accept(action: FileAction, uri: Uri?): Boolean {
        if (state != FileTransfer.Picking(action)) return false
        state = FileTransfer.Idle
        if (uri == null) return false
        if (uri.scheme == ContentResolver.SCHEME_CONTENT && !uri.authority.isNullOrBlank()) return true
        problem = R.string.phone_file_picker_failed
        return false
    }
    val open = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (accept(FileAction.INSPECT, uri) && uri != null) start(FileAction.INSPECT) { key ->
            val catalog = service.listArchive(uri, key)
            if (catalog.points.isEmpty()) problem = R.string.cloud_empty
            else {
                folder = SelectedFolder(uri, catalog)
                chosen = catalog.points.first()
            }
        }
    }
    val audio = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        val source = folder
        val selection = requested
        requested = null
        if (accept(FileAction.SAVE_AUDIO, uri) && uri != null && source != null &&
            selection != null && selection.point == checked?.point) start(FileAction.SAVE_AUDIO) { key ->
            if (!withContext(Dispatchers.IO) { resolver.outsideFolder(source.uri, uri) }) {
                problem = R.string.archive_other_output
                return@start
            }
            service.archiveAudioZip(source.uri, key, source.catalog, selection.point,
                resolver.phoneDocumentTarget(uri), selection.day)
            notify(s.text(R.string.cloud_audio_saved))
        }
    }
    val running = state as? FileTransfer.Running
    if (running != null) {
        GroupCard {
            SettingsRow(s.text(running.action.progress)) {
                TextAction(s.text(R.string.cancel), { running.job.cancel() })
            }
            ProgressLine()
        }
        return
    }

    val ready = state == FileTransfer.Idle
    val source = folder
    val point = chosen
    GroupLabel(s.text(R.string.archive_restore))
    GroupNote(s.text(R.string.archive_offline))
    if (source == null || point == null) {
        CloudInput(s.text(R.string.archive_key), secret, !ready, sensitive = true) {
            secret = it
            problem = null
        }
        GroupNote(s.text(R.string.archive_folder_hint))
        PrimaryButton(s.text(R.string.archive_open), {
            pick(FileAction.INSPECT) { open.launch(null) }
        }, enabled = ready && secret.isNotBlank())
    } else {
        ArchivePointChoice(source.catalog.points, point, ready) { row ->
            checked = null
            problem = null
            chosen = row
        }
        val verified = checked?.takeIf { it.point == point }
        if (verified == null) {
            GroupNote(s.text(R.string.archive_pick_hint))
            PrimaryButton(s.text(R.string.archive_check), {
                start(FileAction.INSPECT) { key ->
                    checked = service.inspectArchive(source.uri, key, source.catalog, point)
                }
            }, enabled = ready)
        } else {
            ArchiveVerification(verified)
            GroupNote(s.text(R.string.archive_no_lines))
            if (verified.records != null && verified.records > 0) {
                GroupNote(s.text(R.string.cloud_restore_note))
                PrimaryButton(s.text(R.string.cloud_text), {
                    start(FileAction.RESTORE_TEXT) { key ->
                        val result = service.restoreArchive(source.uri, key, source.catalog, point)
                        notify(s.text(R.string.phone_archive_imported, result.imported, result.skipped))
                    }
                }, enabled = ready)
            }
            if (verified.days.isNotEmpty()) TextAction(s.text(R.string.cloud_audio_save), {
                choosingAudio = true
            }, enabled = ready)
            if (choosingAudio && ready) PhoneAudioPicker(point, verified.days, file = false,
                cancel = { choosingAudio = false }, choose = {
                    choosingAudio = false
                    requested = it
                    pick(FileAction.SAVE_AUDIO) { audio.launch(it.filename) }
                }, archive = true, allowAll = verified.incomplete == 0)
        }
    }
    problem?.let { GroupNote(s.text(it), color = tacitColors.attention) }
    TextAction(s.text(R.string.cancel), close, enabled = ready)
}

@Composable
internal fun ArchivePointChoice(points: List<PhonePoint>, current: PhonePoint, ready: Boolean, choose: (PhonePoint) -> Unit) {
    val s = uiStrings()
    val latest = points.first()
    var choosing by remember(points) { mutableStateOf(false) }
    GroupCard {
        val date = uiFormat().dateAndClock(current.time, true)
        SettingsRow(s.text(R.string.archive_pick),
            status = if (current == latest) s.text(R.string.archive_latest, date) else date,
            onClick = if (ready) ({ choosing = true }) else null)
    }
    if (current != latest) TextAction(s.text(R.string.archive_return_latest), { choose(latest) }, enabled = ready)
    if (choosing && ready) ArchiveDatePicker(points, { choosing = false }) { row ->
        choosing = false
        choose(row)
    }
}

// Group by the local write date shown in the picker, never by an inferred
// recording date. Only a subsequent inspection can verify those recordings.
internal class ArchiveDates(points: List<PhonePoint>, format: UiFormat, audioOnly: Boolean) {
    val audioCount = points.count { it.clips > 0 }
    val canFilter = audioCount > 0 && audioCount < points.size
    val rows = if (audioOnly && canFilter) points.filter { it.clips > 0 } else points
    val months = if (rows.size > 31) rows.groupBy { format.calendarMonth(it.time) } else emptyMap()
}

@Composable
private fun ArchiveDatePicker(points: List<PhonePoint>, dismiss: () -> Unit, choose: (PhonePoint) -> Unit) {
    val s = uiStrings()
    val format = uiFormat()
    var audioOnly by remember(points) { mutableStateOf(false) }
    val dates = remember(points, format, audioOnly) { ArchiveDates(points, format, audioOnly) }
    var month by remember(dates) { mutableStateOf<YearMonth?>(null) }
    val listingMonths = dates.months.size > 1 && month == null
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(s.text(if (audioOnly) R.string.archive_with_audio else R.string.archive_pick)) },
        text = {
            Column {
                if (dates.canFilter && !audioOnly && month == null) {
                    SettingsRow(s.text(R.string.archive_audio_only),
                        status = s.text(R.string.archive_audio_count, countLabel(points.size), countLabel(dates.audioCount)),
                        onClick = { audioOnly = true })
                    GroupDivider()
                }
                key(dates, month) {
                    LazyColumn(Modifier.heightIn(max = if (listingMonths) 312.dp else 350.dp)) {
                        if (listingMonths) {
                            items(dates.months.keys.toList(), key = { it.toString() }) { group ->
                                val n = dates.months.getValue(group).size
                                SettingsRow(calendarMonthTitle(group, format.lang, s),
                                    value = s.quantity(R.plurals.archive_entries, n, countLabel(n)),
                                    onClick = { month = group })
                            }
                        } else {
                            items(month?.let { dates.months.getValue(it) } ?: dates.rows, key = { it.id }) { row ->
                                val details = if (row.clips == 0) s.text(R.string.archive_text_only)
                                    else s.quantity(R.plurals.archive_clips, row.clips, countLabel(row.clips))
                                SettingsRow(format.dateAndClock(row.time, true),
                                    status = if (row == points.first()) s.text(R.string.archive_latest, details) else details,
                                    onClick = { choose(row) },
                                    trailing = { Text(s.text(R.string.archive_select), color = tacitColors.accent) })
                            }
                        }
                    }
                }
            }
        },
        dismissButton = {
            if (month != null) TextAction(s.text(R.string.archive_months), { month = null })
            else if (audioOnly) TextAction(s.text(R.string.archive_show_all), { audioOnly = false })
        },
        confirmButton = { TextAction(s.text(R.string.cancel), dismiss) },
    )
}

@Composable
internal fun ArchiveVerification(checked: ArchiveInspection) {
    val s = uiStrings()
    val format = uiFormat()
    val count = checked.records
    if (count == null) GroupNote(s.text(R.string.archive_text_bad), color = tacitColors.attention)
    else GroupNote(s.text(R.string.archive_text_checked, s.quantity(R.plurals.cloud_checked_text, count, countLabel(count))))
    val days = checked.days
    if (days.isNotEmpty()) {
        val n = days.sumOf { it.clips }
        val start = format.calendarDate(days.last().first, true)
        val end = format.calendarDate(days.first().first, true)
        GroupNote(s.text(R.string.archive_audio_checked, s.quantity(R.plurals.cloud_audio_day_clips, n, countLabel(n)),
            if (start == end) start else s.text(R.string.archive_range, start, end)))
    } else if (checked.incomplete == 0) GroupNote(s.text(R.string.cloud_checked_no_audio))
    if (checked.incomplete > 0) GroupNote(s.text(R.string.archive_bad_day, checked.incomplete), color = tacitColors.attention)
}
