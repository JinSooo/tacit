package top.jinso.tacit.ui

import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.LocalTranscription
import top.jinso.tacit.audio.SpeechModelTarget
import top.jinso.tacit.audio.SpeechPreparationPhase
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.ui.components.PageBar
import top.jinso.tacit.ui.components.TextAction

@Composable
internal fun RefineRecordingBar(
    app: TacitApp, audio: AudioController, roots: Set<String>, stop: () -> Unit, notify: (String) -> Unit,
    onBack: () -> Unit, actions: @Composable RowScope.() -> Unit,
) {
    val strings = uiStrings()
    val task by audio.modelPreparation.collectAsState()
    val mine = (task.target as? SpeechModelTarget.Recording)?.roots == roots
    val failed = mine && task.phase == SpeechPreparationPhase.ERROR
    var confirm by remember(roots) { mutableStateOf(false) }

    fun start(allowDownload: Boolean) {
        stop()
        runCatching { audio.refineRecording(roots, allowDownload) }.onFailure { notify(strings.text(R.string.models_preparing)) }
    }

    PageBar("", onBack) {
        if (roots.isNotEmpty() && !failed && !(mine && task.busy)) {
            TextAction(strings.text(R.string.asr_refine), { confirm = true }, enabled = !task.busy)
        }
        actions()
    }
    // Outside the app bar so the percentage and cancel action never squeeze out Copy or Share.
    if (mine && (task.busy || failed)) {
        SpeechPreparationStatus(task, audio::cancelModelDownload, Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
            app.recentOperations.record(DiagnosticButton.RETRY)
            if (LocalTranscription.ready(app)) start(false) else confirm = true
        }
    }
    if (mine && task.phase == SpeechPreparationPhase.READY && LocalContentActive.current) {
        LaunchedEffect(task) { audio.takeRefineResult(task)?.let { notify(it.resolve(strings)) } }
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
                    start(download)
                })
            },
        )
    }
}
