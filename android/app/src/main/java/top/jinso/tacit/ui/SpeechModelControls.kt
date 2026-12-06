package top.jinso.tacit.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.SpeechModelCatalog
import top.jinso.tacit.audio.SpeechPreparationPhase
import top.jinso.tacit.audio.SpeechPreparationState
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.ProgressLine
import top.jinso.tacit.ui.components.TextAction

internal fun UiStrings.speechModelSize(): String {
    val roundedMegabytes = (SpeechModelCatalog.totalBytes + 5_000_000) / 10_000_000 * 10
    return text(R.string.models_download_size, roundedMegabytes)
}

internal fun startSpeechModelDownload(audio: AudioController, strings: UiStrings, notify: (String) -> Unit) {
    runCatching { audio.downloadModels() }.onFailure { notify(strings.text(R.string.models_preparing)) }
}

@Composable
internal fun SpeechPreparationStatus(
    preparation: SpeechPreparationState,
    cancel: () -> Unit,
    modifier: Modifier = Modifier,
    retry: (() -> Unit)? = null,
) {
    val strings = uiStrings()
    val message = preparation.message?.resolve(strings)
    val downloading = preparation.phase == SpeechPreparationPhase.DOWNLOADING
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (downloading) {
            val fraction = (preparation.receivedBytes.toFloat() / preparation.totalBytes.coerceAtLeast(1))
                .coerceIn(0f, 1f)
            val progress by animateFloatAsState(fraction, Motion.polled(), label = "download")
            val description = message ?: strings.text(R.string.model_downloading)
            LinearProgressIndicator(
                progress = { progress },
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = description },
                color = tacitColors.accent,
                trackColor = tacitColors.fill,
            )
        } else if (preparation.busy) {
            ProgressLine(Modifier.semantics {
                if (message != null) contentDescription = message
            })
        }
        if (message != null) {
            val label = if (downloading && !preparation.cancelling && preparation.receivedBytes > 0L) {
                val percent = (preparation.receivedBytes * 100 / preparation.totalBytes.coerceAtLeast(1)).coerceIn(0, 100)
                strings.text(R.string.model_download_progress, message, percent)
            } else message
            Caption(label, color = if (preparation.phase == SpeechPreparationPhase.ERROR) tacitColors.attention else tacitColors.muted)
        }
        if (preparation.busy && preparation.phase != SpeechPreparationPhase.IMPORTING) {
            TextAction(
                strings.text(if (preparation.cancelling) R.string.cancelling else R.string.download_cancel),
                cancel,
                enabled = preparation.canCancel,
            )
        }
        if (retry != null) TextAction(
            if (preparation.importFailed) strings.text(R.string.models_download_with_size, strings.speechModelSize())
            else strings.text(R.string.retry),
            retry, color = tacitColors.accent,
        )
    }
}
