package top.jinso.tacit.ui

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.SpeechModelCatalog
import top.jinso.tacit.audio.SpeechModelTarget
import top.jinso.tacit.audio.SpeechPreparationPhase
import top.jinso.tacit.audio.SpeechPreparationState
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.GroupTextInset

internal fun UiStrings.speechModelSize(): String {
    val roundedMegabytes = (SpeechModelCatalog.totalBytes + 5_000_000) / 10_000_000 * 10
    return text(R.string.models_download_size, roundedMegabytes)
}

internal fun startSpeechModelDownload(audio: AudioController, strings: UiStrings, notify: (String) -> Unit) {
    runCatching { audio.downloadModels() }.onFailure { notify(strings.text(R.string.models_preparing)) }
}

internal fun Modifier.modelInset(state: SpeechPreparationState, belowTitle: Boolean = false): Modifier = padding(
    start = GroupTextInset, end = GroupTextInset, top = if (belowTitle) 0.dp else 12.dp,
    bottom = if (state.canCancel || state.phase == SpeechPreparationPhase.ERROR) 4.dp else 16.dp,
)

@Composable
internal fun SpeechPreparationStatus(
    preparation: SpeechPreparationState,
    cancel: () -> Unit,
    modifier: Modifier = Modifier,
    retry: (() -> Unit)? = null,
) {
    val strings = uiStrings()
    val downloading = preparation.phase == SpeechPreparationPhase.DOWNLOADING && !preparation.cancelling
    val precise = preparation.target == SpeechModelTarget.Precise || preparation.target is SpeechModelTarget.Recording
    val message = preparation.message?.resolve(strings) ?: strings.text(R.string.model_downloading)
    when {
        preparation.busy -> {
            val verifying = downloading && preparation.receivedBytes >= preparation.totalBytes
            DownloadProgress(
                label = when {
                    verifying -> strings.text(if (precise) R.string.asr_verifying else R.string.model_verifying)
                    downloading && precise && preparation.receivedBytes == 0L -> strings.text(R.string.asr_connecting)
                    else -> message
                },
                modifier = modifier,
                received = if (downloading && !verifying) preparation.receivedBytes else 0,
                total = preparation.totalBytes.takeIf { downloading && !verifying },
                cancel = cancel.takeIf { preparation.canCancel },
            )
        }
        preparation.phase == SpeechPreparationPhase.ERROR && retry != null -> DownloadProblem(
            if (precise && preparation.message?.label !in listOf(R.string.asr_unavailable, R.string.asr_failed))
                strings.text(R.string.asr_problem, message) else message,
            if (preparation.importFailed) strings.text(R.string.models_download_with_size, strings.speechModelSize())
            else strings.text(R.string.retry),
            retry, modifier,
        )
        preparation.message != null -> Caption(message, modifier)
    }
}
