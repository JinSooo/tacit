package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioCleanupProblem
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.EditHints
import top.jinso.tacit.ui.components.TextAction
import java.time.LocalDate
import java.util.concurrent.CompletableFuture

internal class LocalActivityMenuActions(
    val rewrite: (LocalActivityTarget, String) -> Unit,
    val delete: (LocalActivityTarget) -> Unit,
    val showCleanup: () -> Unit,
    val explainBlockedEdit: (() -> Unit)? = null,
)

private sealed interface LocalActivityDialog {
    data class Rewrite(val target: LocalActivityTarget, val description: String) : LocalActivityDialog
    data class Delete(val preview: LocalActivityDeletePreview, val changed: Boolean = false) : LocalActivityDialog
    data object AudioPending : LocalActivityDialog
    data object EditBlocked : LocalActivityDialog
}

@Composable
internal fun localActivityDialogs(
    app: TacitApp, day: LocalDate, cleanup: AudioCleanupProblem?, notify: (String) -> Unit,
    onDeleted: (Set<String>) -> Unit,
): LocalActivityMenuActions {
    val actions = remember(app) { LocalActivityActions(app) }
    val scope = rememberCoroutineScope()
    val strings = uiStrings()
    val format = uiFormat()
    var dialog by remember(day) { mutableStateOf<LocalActivityDialog?>(null) }
    var busy by remember(day) { mutableStateOf(false) }
    var failed by remember(day) { mutableStateOf(false) }
    fun dismiss() {
        if (!busy) {
            dialog = null
            failed = false
        }
    }
    fun <T> submit(task: () -> CompletableFuture<T>, receive: (T) -> Unit) {
        if (busy) return
        busy = true
        if (dialog != LocalActivityDialog.AudioPending && dialog != LocalActivityDialog.EditBlocked) failed = false
        scope.launch {
            try {
                receive(withContext(Dispatchers.IO) { task().get() })
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                if (dialog == null) notify(strings.text(R.string.operation_failed)) else failed = true
            } finally {
                busy = false
            }
        }
    }
    fun gone() {
        dialog = null
        notify(strings.text(R.string.activity_no_longer_available))
    }
    val cancel: @Composable () -> Unit = {
        TextAction(strings.text(R.string.cancel), ::dismiss, enabled = !busy)
    }
    val error: @Composable () -> Unit = {
        if (failed) Text(strings.text(R.string.operation_failed), color = tacitColors.attention)
    }
    when (val current = dialog) {
        is LocalActivityDialog.Rewrite -> {
            var description by remember(current) { mutableStateOf(current.description) }
            TacitDialog(
                onDismissRequest = ::dismiss,
                title = { Text(strings.text(R.string.activity_rewrite_title)) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(description, { description = it }, Modifier.fillMaxWidth(),
                            label = { Text(strings.text(R.string.activity_description)) },
                            enabled = !busy, minLines = 3, maxLines = 7)
                        error()
                    }
                },
                confirmButton = {
                    TextAction(strings.text(R.string.save), {
                        app.recentOperations.record(DiagnosticButton.SEGMENT_REWRITE_CONFIRM)
                        val input = description
                        submit({ actions.rewrite(current.target, input) }) { saved ->
                            app.prefs.editHints.recordAction(EditHints.Kind.TIMELINE, completed = saved)
                            if (saved) {
                                dialog = null
                                notify(strings.text(R.string.saved))
                            } else gone()
                        }
                    }, enabled = !busy && description.isNotBlank() && description.trim() != current.description.trim(), color = tacitColors.accent)
                },
                dismissButton = cancel,
            )
        }
        is LocalActivityDialog.Delete -> {
            val preview = current.preview
            val audio = preview.retainedAudio
            val roots = preview.target.roots.size
            TacitDialog(
                onDismissRequest = ::dismiss,
                title = { Text(strings.text(R.string.activity_delete_title)) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (current.changed) Text(strings.text(R.string.activity_delete_changed))
                        Text(listOf(format.clock(preview.start), preview.description).filter(String::isNotBlank).joinToString(" · "))
                        val texts = strings.quantity(R.plurals.activity_text_count, roots, countLabel(roots))
                        val clips = if (audio > 0) strings.quantity(R.plurals.activity_audio_count, audio, countLabel(audio)) else null
                        Text(when {
                            preview.unknownRange && clips != null -> strings.text(R.string.activity_delete_partial_warning, texts, clips)
                            preview.unknownRange -> strings.text(R.string.activity_delete_range_warning, texts)
                            clips != null -> strings.text(R.string.activity_delete_message, clips, texts)
                            else -> strings.text(R.string.activity_delete_text_message, texts)
                        })
                        preview.impact.details(strings).forEach { Text(it) }
                        error()
                    }
                },
                confirmButton = {
                    TextAction(strings.text(R.string.delete), {
                        app.recentOperations.record(DiagnosticButton.SEGMENT_DELETE_CONFIRM)
                        submit({ actions.delete(preview) }) { result ->
                            app.prefs.editHints.recordAction(
                                EditHints.Kind.TIMELINE, completed = result == LocalActivityDeletion.Done,
                            )
                            when (result) {
                                LocalActivityDeletion.Gone -> gone()
                                is LocalActivityDeletion.Changed -> dialog = LocalActivityDialog.Delete(result.preview, changed = true)
                                LocalActivityDeletion.Done -> {
                                    onDeleted(preview.target.roots)
                                    dialog = null
                                    notify(strings.text(R.string.deleted))
                                }
                                LocalActivityDeletion.AudioPending -> {
                                    onDeleted(preview.target.roots)
                                    dialog = LocalActivityDialog.AudioPending
                                }
                            }
                        }
                    }, enabled = !busy, color = tacitColors.attention)
                },
                dismissButton = cancel,
            )
        }
        LocalActivityDialog.AudioPending, LocalActivityDialog.EditBlocked -> {
            val editing = current == LocalActivityDialog.EditBlocked
            // A background retry can finish while the dialog is open.
            if (cleanup == null) {
                LaunchedEffect(busy) { if (!busy) dialog = null }
            } else {
                val unknown = cleanup == AudioCleanupProblem.UNKNOWN_RANGE
                TacitDialog(
                    onDismissRequest = ::dismiss,
                    title = {
                        val title = when {
                            editing && failed -> R.string.activity_edit_retry_failed
                            failed -> R.string.activity_delete_still_pending
                            editing -> R.string.activity_edit_blocked
                            else -> R.string.activity_delete_audio_pending
                        }
                        Text(strings.text(title), Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    },
                    text = {
                        val message = when {
                            editing && unknown -> R.string.activity_edit_range_unknown
                            editing -> R.string.activity_edit_wait
                            !unknown -> R.string.activity_delete_audio_wait
                            app.prefs.retentionDays == 0 -> R.string.activity_delete_range_forever
                            else -> R.string.activity_delete_range_unknown
                        }
                        val body = LocalTextStyle.current.copy(lineBreak = LineBreak.Heading)
                        Text(strings.text(message), style = body)
                        if (editing && unknown && app.prefs.retentionDays == 0) {
                            Text(strings.text(R.string.activity_edit_range_forever), style = body)
                        }
                    },
                    confirmButton = {
                        TextAction(strings.text(R.string.activity_delete_retry_audio), {
                            app.recentOperations.record(DiagnosticButton.RETRY)
                            submit(actions::retryAudioDeletion) {
                                app.prefs.editHints.recordAction(EditHints.Kind.TIMELINE, completed = true)
                                dialog = null
                                notify(strings.text(R.string.activity_delete_audio_done))
                            }
                        }, enabled = !busy, color = tacitColors.accent)
                    },
                    dismissButton = { TextAction(strings.text(R.string.close), ::dismiss, enabled = !busy) },
                )
            }
        }
        null -> Unit
    }
    return LocalActivityMenuActions(
        rewrite = { target, description ->
            if (!busy) {
                app.recentOperations.record(DiagnosticButton.SEGMENT_REWRITE_OPEN)
                dialog = LocalActivityDialog.Rewrite(target, description)
            }
        },
        explainBlockedEdit = if (cleanup == null) null else ({
            if (!busy) {
                failed = false
                dialog = LocalActivityDialog.EditBlocked
            }
        }),
        showCleanup = {
            if (!busy && cleanup != null) {
                failed = false
                dialog = LocalActivityDialog.AudioPending
            }
        },
        delete = { target ->
            if (!busy) {
                app.recentOperations.record(DiagnosticButton.SEGMENT_DELETE_OPEN)
                submit({ actions.previewDelete(target) }) { preview ->
                    if (preview == null) gone()
                    else dialog = LocalActivityDialog.Delete(preview, changed = preview.target != target)
                }
            }
        },
    )
}
