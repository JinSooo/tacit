package top.jinso.tacit.audio

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import top.jinso.tacit.R
import top.jinso.tacit.i18n.UiMessage
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor

/** One model operation per audio runtime. Screens only observe it and send explicit user actions. */
internal class SpeechModelPreparation(private val worker: Executor) {
    private val current = MutableStateFlow(SpeechPreparationState())
    val state = current.asStateFlow()
    private var cancellation: ModelDownloadCancellation? = null
    private var lastProgress = 0L

    @Synchronized fun begin(
        phase: SpeechPreparationPhase,
        target: SpeechModelTarget = SpeechModelTarget.Base,
    ): ModelDownloadCancellation {
        check(!current.value.busy) { "模型正在准备，请等待完成或取消下载" }
        val total = when (target) {
            SpeechModelTarget.Base -> SpeechModelCatalog.totalBytes
            SpeechModelTarget.Acceleration -> QnnCatalog.archive.bytes
            else -> LocalTranscription.bytes
        }
        val label = if (phase == SpeechPreparationPhase.IMPORTING) R.string.model_wait_recording
            else R.string.model_connecting_download
        current.value = SpeechPreparationState(phase, totalBytes = total, target = target, message = UiMessage(label))
        return ModelDownloadCancellation().also { cancellation = it }
    }

    @Synchronized fun cancel() {
        if (current.value.canCancel && cancellation?.cancel() == true)
            current.value = current.value.copy(cancelling = true, message = UiMessage(R.string.download_cancelling))
    }

    @Synchronized fun update(phase: SpeechPreparationPhase, bytes: Long, message: UiMessage) {
        val old = current.value
        if (old.cancelling) return
        if (phase == SpeechPreparationPhase.DOWNLOADING) {
            // Keep the first byte, source restarts and final byte. Avoid recomposing on every socket read.
            val now = System.nanoTime()
            if (old.receivedBytes > 0 && bytes in old.receivedBytes until old.totalBytes &&
                now - lastProgress < 100_000_000L) return
            lastProgress = now
        }
        current.value = old.copy(phase = phase, receivedBytes = bytes, message = message)
    }

    @Synchronized fun finish(error: Throwable?, result: UiMessage? = null) {
        val finished = current.value.finished(error)
        current.value = if (finished.phase == SpeechPreparationPhase.READY) finished.copy(message = result) else finished
        cancellation = null
    }

    @Synchronized fun takeRefineResult(shown: SpeechPreparationState): UiMessage? {
        if (shown.target !is SpeechModelTarget.Recording || shown.phase != SpeechPreparationPhase.READY ||
            current.value !== shown) return null
        current.value = SpeechPreparationState()
        return shown.message
    }

    /** A single recording and a change of default share the files, never the effect of finishing. */
    fun preparePrecise(
        roots: Set<String>?,
        prepare: (ModelDownloadCancellation, (Long) -> Unit) -> PreparedPreciseModel,
        select: () -> Unit,
        refine: (Set<String>, PreparedPreciseModel) -> Int,
    ) {
        require(roots == null || roots.isNotEmpty())
        val target = if (roots == null) SpeechModelTarget.Precise else SpeechModelTarget.Recording(roots.toSet())
        val token = begin(SpeechPreparationPhase.DOWNLOADING, target)
        CompletableFuture.supplyAsync({
            token.check()
            prepare(token) { bytes ->
                val label = if (bytes == 0L) R.string.model_connecting_download else R.string.asr_downloading
                update(SpeechPreparationPhase.DOWNLOADING, bytes, UiMessage(label))
            }.use { model ->
                val label = if (roots == null) R.string.asr_preparing else R.string.asr_running
                update(SpeechPreparationPhase.APPLYING, LocalTranscription.bytes, UiMessage(label))
                token.check() // Also covers the cached path, which skips the atomic file commit.
                if (target is SpeechModelTarget.Recording) {
                    val count = refine(target.roots, model)
                    if (count == 0) throw SpeechModelProblem(R.string.asr_failed)
                    UiMessage(if (count == target.roots.size) R.string.asr_done else R.string.asr_partial)
                } else {
                    select()
                    null
                }
            }
        }, worker).whenComplete { result, error -> finish(error, result) }
    }
}
