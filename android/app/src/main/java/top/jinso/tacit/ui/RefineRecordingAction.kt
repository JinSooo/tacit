package top.jinso.tacit.ui

import androidx.compose.material3.Text
import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.LocalTranscription
import top.jinso.tacit.audio.SpeechModelProblem
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.TextAction

@Composable
internal fun RefineRecordingAction(
    app: TacitApp, audio: AudioController, roots: Set<String>, stop: () -> Unit, notify: (String) -> Unit,
) {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    var running by remember { mutableStateOf(false) }
    var progress by remember { mutableStateOf<Int?>(null) }
    var confirm by remember(roots) { mutableStateOf(false) }
    if (running) {
        Caption(progress?.let { strings.text(R.string.asr_progress, it) } ?: strings.text(R.string.asr_running))
    } else if (roots.isNotEmpty()) {
        TextAction(strings.text(R.string.asr_refine), { confirm = true })
    }
    if (confirm) {
        val download = remember { !LocalTranscription.ready(app) }
        TacitDialog(
            onDismissRequest = { confirm = false },
            title = { Text(strings.text(R.string.asr_refine_title)) },
            text = { Text(listOfNotNull(strings.text(R.string.asr_refine_text),
                if (download) strings.text(R.string.asr_refine_size) else null).joinToString(" ")) },
            dismissButton = { TextAction(strings.text(R.string.cancel), { confirm = false }) },
            confirmButton = {
                TextAction(strings.text(R.string.asr_start), {
                    confirm = false
                    running = true
                    stop()
                    scope.launch {
                        try {
                            preparePrecise(app) { progress = it }
                            progress = null
                            val count = withContext(Dispatchers.IO) { audio.refineRecording(roots).get() }
                            notify(strings.text(when (count) {
                                0 -> R.string.asr_failed
                                roots.size -> R.string.asr_done
                                else -> R.string.asr_partial
                            }))
                        } catch (error: CancellationException) {
                            throw error
                        } catch (error: Exception) {
                            notify(strings.text((error as? SpeechModelProblem)?.label ?: R.string.asr_failed))
                        } finally {
                            running = false
                            progress = null
                        }
                    }
                })
            },
        )
    }
}
