package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.ui.components.*

private val recentMinutes = listOf(15, 60, 180)

/** Deletes what this phone just recorded. The period shown when confirming is the period that is deleted. */
@Composable
internal fun RecentRecordingDeletion(app: TacitApp, audio: AudioController, connected: Boolean, notify: (String) -> Unit) {
    val strings = uiStrings()
    val cleanup by audio.cleanupProblem.collectAsState()
    if (cleanup != null) {
        SettingsRow(strings.text(R.string.delete_recent_recordings), status = strings.text(R.string.audio_cleanup_wait))
        return
    }
    RecentRecordingDeletionButton(connected, onOpen = {
        app.recentOperations.record(DiagnosticButton.RECENT_DELETE_OPEN)
        System.currentTimeMillis()
    }) { from ->
        app.recentOperations.record(DiagnosticButton.RECENT_DELETE_CONFIRM)
        val deletion = audio.deleteSince(from)
        withContext(Dispatchers.IO) { deletion.get() }
        notify(strings.text(R.string.deleted))
    }
}

@Composable
internal fun RecentRecordingDeletionButton(connected: Boolean, onOpen: () -> Long, delete: suspend (Long) -> Unit) {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    var opened by remember { mutableStateOf<Long?>(null) }
    var retryFrom by remember { mutableStateOf<Long?>(null) }
    var busy by remember { mutableStateOf(false) }
    TextButton(
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        enabled = !busy,
        onClick = {
            if (!busy) {
                retryFrom = null
                opened = onOpen()
            }
        },
    ) {
        Text(strings.text(if (busy) R.string.deleting else R.string.delete_recent_recordings),
            style = MaterialTheme.typography.bodyLarge, color = tacitColors.attention)
    }
    val now = opened ?: return
    if (busy) return
    RecentRecordingDialog(now, connected, retryFrom, onDismiss = { opened = null }) { from ->
        if (busy) return@RecentRecordingDialog
        busy = true
        scope.launch {
            try {
                delete(from)
                opened = null
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                // A fresh rolling window could miss the very tail that failed to delete.
                // Show the original start and ask again before deleting through the new "now".
                retryFrom = from
            } finally {
                busy = false
            }
        }
    }
}

@Composable
internal fun RecentRecordingDialog(now: Long, connected: Boolean, retryFrom: Long? = null,
                                   onDismiss: () -> Unit, onConfirm: (Long) -> Unit) {
    val strings = uiStrings()
    val format = uiFormat()
    var minutes by remember(now) { mutableIntStateOf(recentMinutes.first()) }
    val from = retryFrom ?: (now - minutes * 60_000L)
    val clock = format.clock(from).replace(' ', '\u00a0')
    TacitDialog(
        onDismissRequest = onDismiss,
        title = { Text(strings.text(if (retryFrom == null) R.string.delete_recent_recordings else R.string.delete_retry)) },
        text = {
            Column {
                if (retryFrom == null) {
                    val labels = recentMinutes.map { strings.text(R.string.last_duration, format.durationLabel(it * 60_000L)) }
                    RecentPeriodChoices(labels, recentMinutes.indexOf(minutes)) { minutes = recentMinutes[it] }
                }
                Text(strings.text(if (connected) R.string.delete_recent_recordings_connected else R.string.delete_recent_recordings_message, clock),
                    Modifier.padding(top = 12.dp), style = MaterialTheme.typography.bodyLarge.copy(lineBreak = LineBreak.Heading))
            }
        },
        confirmButton = {
            TextAction(strings.text(R.string.delete_permanently), {
                onConfirm(from)
            }, color = tacitColors.attention)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), onDismiss) },
    )
}

@Composable
internal fun RecentPeriodChoices(labels: List<String>, selected: Int, onSelect: (Int) -> Unit) {
    val style = MaterialTheme.typography.bodyLarge
    val measure = rememberTextMeasurer()
    BoxWithConstraints(Modifier.fillMaxWidth().selectableGroup()) {
        val widest = labels.maxOf { measure.measure(it, style, softWrap = false).size.width }
        val minCell = with(LocalDensity.current) { widest.toDp() } + 24.dp
        if (maxWidth >= minCell * labels.size + 8.dp * (labels.size - 1)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                labels.forEachIndexed { index, label ->
                    val chosen = index == selected
                    Box(Modifier.weight(1f).heightIn(min = 48.dp).clip(MaterialTheme.shapes.small)
                        .background(if (chosen) tacitColors.accentContainer else tacitColors.fill)
                        .then(if (chosen) Modifier.border(1.dp, tacitColors.accent, MaterialTheme.shapes.small) else Modifier)
                        .selectable(chosen, role = Role.RadioButton, onClick = { onSelect(index) })
                        .padding(8.dp), contentAlignment = Alignment.Center) {
                        Text(label, style = style, color = if (chosen) tacitColors.accent else tacitColors.ink)
                    }
                }
            }
        } else {
            Column {
                labels.forEachIndexed { index, label ->
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                        .selectable(index == selected, role = Role.RadioButton, onClick = { onSelect(index) }),
                        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(index == selected, onClick = null)
                        Text(label, color = tacitColors.ink)
                    }
                }
            }
        }
    }
}
