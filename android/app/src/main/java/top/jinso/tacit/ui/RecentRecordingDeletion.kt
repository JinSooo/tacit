package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import androidx.compose.foundation.layout.*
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
    val format = uiFormat()
    val scope = rememberCoroutineScope()
    var opened by remember { mutableStateOf<Long?>(null) }
    var minutes by remember { mutableIntStateOf(recentMinutes.first()) }
    var busy by remember { mutableStateOf(false) }
    SettingsRow(
        strings.text(R.string.delete_recent_recordings),
        value = if (busy) strings.text(R.string.deleting) else null,
        onClick = {
            if (!busy) {
                app.recentOperations.record(DiagnosticButton.RECENT_DELETE_OPEN)
                minutes = recentMinutes.first()
                opened = System.currentTimeMillis()
            }
        },
    )
    val now = opened ?: return
    val from = now - minutes * 60_000L
    AlertDialog(
        onDismissRequest = { opened = null },
        title = { Text(strings.text(R.string.delete_recent_recordings)) },
        text = {
            Column {
                Column(Modifier.selectableGroup()) {
                    recentMinutes.forEach { choice ->
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                .selectable(choice == minutes, role = Role.RadioButton, onClick = { minutes = choice }),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(choice == minutes, onClick = null)
                            Text(strings.text(R.string.last_duration, format.durationLabel(choice * 60_000L)), color = tacitColors.ink)
                        }
                    }
                }
                Text(strings.text(if (connected) R.string.delete_recent_recordings_connected else R.string.delete_recent_recordings_message, format.clock(from)), Modifier.padding(top = 12.dp))
            }
        },
        confirmButton = {
            TextAction(strings.text(R.string.delete_permanently), {
                app.recentOperations.record(DiagnosticButton.RECENT_DELETE_CONFIRM)
                opened = null
                busy = true
                scope.launch {
                    try {
                        withContext(Dispatchers.IO) { audio.deleteSince(from).get() }
                        notify(strings.text(R.string.deleted))
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        notify(strings.text(R.string.delete_retry))
                    } finally {
                        busy = false
                    }
                }
            }, color = tacitColors.attention)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), { opened = null }) },
    )
}
