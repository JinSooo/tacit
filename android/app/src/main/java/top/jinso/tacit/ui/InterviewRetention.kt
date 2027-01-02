package top.jinso.tacit.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.INTERVIEW_LIMIT_MINUTES
import top.jinso.tacit.audio.Interview
import top.jinso.tacit.audio.RecordingReview
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.ui.components.*

@Composable
private fun recordingLabel(review: RecordingReview): String {
    val format = uiFormat()
    val duration = review.end - review.start
    if (duration >= 60_000) return format.detailTimeLabel(review.start, review.end, includeYear = true)
    val time = uiStrings().text(R.string.date_and_time, format.calendarDate(review.start, year = true),
        format.clock(review.start, seconds = true))
    return time + format.recordingDuration(duration)?.let { " · $it" }.orEmpty()
}

/** This entry has no route to request microphone permission or turn daily recording on. */
@Composable
internal fun InterviewRecordingRow(
    active: Interview?, keepFuture: () -> Boolean, start: (Boolean) -> Boolean, end: (String) -> Unit,
    notify: (String) -> Unit, days: Int?,
) {
    val strings = uiStrings()
    val usual = days?.let { strings.text(R.string.interview_daily_retention, uiFormat().retentionLabel(it)) }
        ?: strings.text(R.string.interview_using_policy)
    var asking by remember { mutableStateOf(false) }
    if (active != null) {
        SettingsRow(strings.text(R.string.interview_end), icon = PhIcons.Stop,
            status = if (active.keep) strings.text(R.string.interview_keeping) else usual,
            onClick = { end(active.id) }, trailing = {})
    } else {
        SettingsRow(strings.text(R.string.interview_start), icon = PhIcons.Play, onClick = { asking = true })
    }
    if (asking) {
        var keep by remember { mutableStateOf(keepFuture()) }
        TacitDialog(
            onDismissRequest = { asking = false },
            title = { Text(strings.text(R.string.interview_start)) },
            text = {
                Text(strings.text(R.string.interview_start_message, INTERVIEW_LIMIT_MINUTES))
                SettingsRow(strings.text(R.string.interview_keep_this), checked = keep,
                    onClick = { keep = !keep }, trailing = { RecordingSwitch(keep) })
                Caption(if (keep) strings.text(R.string.interview_keep_hint) else usual)
            },
            confirmButton = {
                TextAction(strings.text(R.string.interview_start), {
                    asking = false
                    if (!start(keep)) notify(strings.text(R.string.interview_unavailable))
                }, color = tacitColors.accent)
            },
            dismissButton = { TextAction(strings.text(R.string.cancel), { asking = false }) },
        )
    }
}

@Composable
internal fun InterviewRetentionSettings(
    audio: AudioController, prefs: Preferences, enabled: Boolean, notify: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val strings = uiStrings()
    var future by remember(prefs) { mutableStateOf(prefs.keepFutureInterviews) }
    var asking by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var showKept by remember { mutableStateOf(false) }
    var listening by remember { mutableStateOf<String?>(null) }
    var selection by remember { mutableStateOf<RecordingReview?>(null) }
    val version by audio.changes.collectAsState()
    val kept by produceState(emptyList<RecordingReview>(), audio, version) {
        try {
            value = withContext(Dispatchers.IO) { audio.keptRecordings().get() }
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { value = emptyList() }
    }
    fun update(value: Boolean) {
        if (saving || !enabled) return
        asking = false
        saving = true
        scope.launch {
            try {
                withContext(Dispatchers.IO) { prefs.keepFutureInterviews = value }
                future = value
            } catch (error: CancellationException) { throw error }
            catch (_: Exception) {
                future = prefs.keepFutureInterviews
                notify(strings.text(R.string.operation_failed))
            } finally { saving = false }
        }
    }
    GroupCard {
        SettingsRow(strings.text(R.string.interview_future), checked = future,
            onClick = if (enabled && !saving) { { if (future) update(false) else asking = true } } else null,
            trailing = { RecordingSwitch(future) })
        if (kept.isNotEmpty()) {
            GroupDivider()
            SettingsRow(strings.text(R.string.recording_kept_list), value = countLabel(kept.size),
                onClick = if (enabled) { { showKept = true } } else null)
        }
    }
    if (asking) TacitDialog(
        onDismissRequest = { asking = false },
        title = { Text(strings.text(R.string.interview_future_question)) },
        text = {
            Text(strings.text(R.string.interview_future_detail))
            Caption(strings.text(R.string.interview_keep_hint))
        },
        confirmButton = { TextAction(strings.text(R.string.interview_future_confirm), { update(true) },
            enabled = enabled && !saving, color = tacitColors.accent) },
        dismissButton = { TextAction(strings.text(R.string.cancel), { asking = false }) },
    )
    if (showKept && kept.isNotEmpty()) {
        TacitDialogSurface(onDismissRequest = { showKept = false }) { inset ->
            Column(Modifier.padding(vertical = 12.dp)) {
                Text(strings.text(R.string.recording_kept_list), Modifier.padding(horizontal = inset, vertical = 8.dp))
                LazyColumn(Modifier.weight(1f, fill = false)) {
                    items(kept, key = { it.group!! }) { review ->
                        val canListen = review.parts.any { it.interviewPreview }
                        SettingsRow(recordingLabel(review),
                            status = strings.text(if (canListen) R.string.interview_listen_or_release
                                else R.string.recording_restore_policy),
                            onClick = {
                                showKept = false
                                if (canListen) listening = review.group else selection = review
                            })
                    }
                }
                Box(Modifier.align(Alignment.End).padding(horizontal = inset)) {
                    TextAction(strings.text(R.string.close), { showKept = false })
                }
            }
        }
    }
    kept.firstOrNull { it.group == listening }?.let { review ->
        InterviewPlayback(audio, review, notify, close = { listening = null },
            release = { listening = null; selection = review })
    }
    selection?.let { review ->
        RecordingRetentionDialog(audio, review, notify) { selection = null }
    }
}

@Composable
private fun InterviewPlayback(
    audio: AudioController, review: RecordingReview, notify: (String) -> Unit, close: () -> Unit, release: () -> Unit,
) {
    val owner = remember { Any() }
    val scope = rememberCoroutineScope()
    val lifecycle = (LocalActivity.current as? LifecycleOwner)?.lifecycle
    val strings = uiStrings()
    val format = uiFormat()
    val playing by audio.playingSpeaker.collectAsState()
    val parts = remember(review) { review.parts.filter { it.interviewPreview }.sortedBy { it.start } }
    DisposableEffect(audio, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) audio.stopTranscriptPlayback(owner)
        }
        lifecycle?.addObserver(observer)
        onDispose {
            lifecycle?.removeObserver(observer)
            audio.stopTranscriptPlayback(owner)
        }
    }
    TacitDialogSurface(onDismissRequest = close) { inset ->
        Column(Modifier.padding(vertical = 12.dp)) {
            Text(strings.text(R.string.interview_listen), Modifier.padding(horizontal = inset, vertical = 8.dp))
            LazyColumn(Modifier.weight(1f, fill = false)) {
                items(parts, key = { it.id }) { part ->
                    val active = playing == part.playbackKey
                    SettingsRow(format.clock(part.start, seconds = true), value = format.recordingDuration(part.duration),
                        trailing = {
                            Icon(if (active) PhIcons.Stop else PhIcons.Play,
                                strings.text(if (active) R.string.preview_stop else R.string.preview_play),
                                Modifier.size(20.dp), tint = tacitColors.muted)
                        },
                        onClick = {
                            val request = audio.playInterview(part, owner)
                            scope.launch {
                                try { withContext(Dispatchers.IO) { request.get() } }
                                catch (error: CancellationException) { throw error }
                                catch (_: Exception) { notify(strings.text(R.string.preview_unavailable)) }
                            }
                        })
                }
            }
            FlowRow(Modifier.fillMaxWidth().padding(horizontal = inset),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                TextAction(strings.text(R.string.recording_restore_policy), release)
                TextAction(strings.text(R.string.close), close)
            }
        }
    }
}

@Composable
internal fun RecordingRetentionAction(
    audio: AudioController, roots: Set<String>, audioVersion: Long, vaultVersion: Long, notify: (String) -> Unit,
) {
    val strings = uiStrings()
    var selection by remember(roots) { mutableStateOf<RecordingReview?>(null) }
    val found by produceState<RecordingReview?>(null, audio, roots, audioVersion, vaultVersion) {
        try {
            value = withContext(Dispatchers.IO) { audio.reviewRecording(roots).get() }
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { value = null }
    }
    found?.takeIf { it.roots == roots }?.let { review ->
        val kept = review.group != null
        TextAction(strings.text(if (kept) R.string.recording_manage else R.string.recording_keep_this),
            { selection = review }, icon = if (kept) PhIcons.Check else PhIcons.Timer)
    }
    selection?.let { review ->
        RecordingRetentionDialog(audio, review, notify) { selection = null }
    }
}

@Composable
private fun RecordingRetentionDialog(
    audio: AudioController, review: RecordingReview, notify: (String) -> Unit, dismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val strings = uiStrings()
    val format = uiFormat()
    val release = review.group != null
    val removes = remember(review) { release && review.removesAudio(System.currentTimeMillis()) }
    var busy by remember { mutableStateOf(false) }
    fun confirm() {
        if (busy) return
        busy = true
        scope.launch {
            try {
                val saved = withContext(Dispatchers.IO) { audio.changeRecordingRetention(review, removes).get() }
                notify(strings.text(when {
                    !saved -> R.string.recording_retention_changed
                    release -> R.string.recording_restore_done
                    else -> R.string.recording_kept
                }))
            } catch (error: CancellationException) { throw error }
            catch (_: Exception) { notify(strings.text(R.string.operation_failed)) }
            finally { dismiss() }
        }
    }
    TacitDialog(
        onDismissRequest = { if (!busy) dismiss() },
        title = { Text(strings.text(if (release) R.string.recording_restore_question else R.string.recording_keep_question)) },
        text = {
            Text(recordingLabel(review))
            if (release) Text(strings.text(
                if (removes) R.string.recording_restore_expired else R.string.recording_restore_detail,
                format.retentionLabel(review.days)))
            else Text(strings.text(R.string.recording_keep_detail))
            if (busy) ProgressLine()
        },
        confirmButton = {
            TextAction(strings.text(when {
                removes -> R.string.recording_restore_delete
                release -> R.string.recording_restore_policy
                else -> R.string.recording_keep_confirm
            }), ::confirm, enabled = !busy, color = if (removes) tacitColors.attention else tacitColors.accent)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), dismiss, enabled = !busy) },
    )
}
