package top.jinso.tacit.audio

import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import top.jinso.tacit.R
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletionException
import java.util.concurrent.ExecutionException

class SpeechPreparationStateTest {
    private val chinese = TestStrings(AppLang.ZH)

    @Test fun leavingWhilePreparingDoesNotChangeTheSelectedRecordingOrTheDefault() {
        val worker = ArrayDeque<Runnable>()
        val jobs = SpeechModelPreparation { worker.addLast(it) }
        val selection = mutableSetOf("example-A")
        var processed: Set<String>? = null
        var defaultChanged = false
        jobs.preparePrecise(selection, { _, progress -> progress(12_000); PreparedPreciseModel() },
            select = { defaultChanged = true }, refine = { roots, _ -> processed = roots; 1 })
        selection.clear()
        selection.add("example-B")
        val state = jobs.state.value
        assertTrue(state.canCancel)
        assertFalse(state.preparingBase)
        assertEquals(SpeechModelTarget.Recording(setOf("example-A")), state.target)
        assertThrows(IllegalStateException::class.java) { jobs.begin(SpeechPreparationPhase.DOWNLOADING) }
        worker.removeFirst().run()
        assertEquals(setOf("example-A"), processed)
        assertFalse(defaultChanged)
        val completed = jobs.state.value
        assertEquals(R.string.asr_done, jobs.takeRefineResult(completed)?.label)
        assertNull(jobs.takeRefineResult(completed))
    }

    @Test fun cancelledAndFailedPreciseDownloadsKeepFastUntilASuccessfulRetry() {
        val jobs = SpeechModelPreparation { it.run() }
        var switches = 0
        fun run(prepare: (ModelDownloadCancellation, (Long) -> Unit) -> Unit) {
            jobs.preparePrecise(null, { token, progress -> prepare(token, progress); PreparedPreciseModel() }, select = {
                check(!jobs.state.value.canCancel)
                switches++
            }, refine = { _, _ -> error("Unexpected one-off transcription") })
        }
        run { _, progress ->
            progress(4_096)
            jobs.cancel()
            // Even a cached preparation that returns normally must honor the earlier cancellation.
        }
        assertEquals(SpeechPreparationPhase.CANCELLED, jobs.state.value.phase)
        run { _, _ -> throw java.net.SocketTimeoutException() }
        assertEquals(SpeechPreparationPhase.ERROR, jobs.state.value.phase)
        assertEquals(SpeechModelTarget.Precise, jobs.state.value.target)
        assertEquals(0, switches)
        run { token, _ -> token.commit {} }
        assertEquals(1, switches)
        assertEquals(SpeechPreparationPhase.READY, jobs.state.value.phase)
    }

    @Test fun cancellationDuringValidationKeepsExistingModelAndEndsProgress() {
        val validating = SpeechPreparationState(SpeechPreparationPhase.VALIDATING, cancelling = true)
        val finished = validating.finished(CompletionException(ExecutionException(CancellationException())))

        assertEquals(SpeechPreparationPhase.CANCELLED, finished.phase)
        assertEquals("已取消下载", finished.message?.resolve(chinese))
        assertFalse(finished.busy)
        assertFalse(finished.cancelling)
    }

    @Test fun wrongFolderShowsAnInstructionInSpeechSettings() {
        val importing = SpeechPreparationState(SpeechPreparationPhase.IMPORTING)
        val missing = "sense-voice/tokens.txt, silero_vad.onnx"
        val finished = importing.finished(CompletionException(SpeechModelProblem(R.string.model_folder_incomplete, missing)))

        assertEquals(SpeechPreparationPhase.ERROR, finished.phase)
        assertEquals("请选择包含 sense-voice 和 silero_vad.onnx 的上一级文件夹，当前所选文件夹缺少 $missing。", finished.message?.resolve(chinese))
        assertFalse(finished.busy)
        // Trying again after a failed import starts the download, so the action has to name its size.
        assertEquals(true, finished.importFailed)
        assertFalse(SpeechPreparationState(SpeechPreparationPhase.DOWNLOADING).finished(java.net.SocketTimeoutException()).importFailed)
    }

    @Test fun exceptionDetailsAreNotShownToTheUser() {
        val error = IllegalArgumentException("模型损坏 /data/local/private-model")
        val finished = SpeechPreparationState().finished(error)
        assertEquals("模型准备失败，请检查网络、存储空间和模型文件后重试", finished.message?.resolve(chinese))
    }

    @Test fun recordingPausesRemainVisibleWhenProcessingResumesAfterModelReplacement() {
        val ready = SpeechPreparationState(SpeechPreparationPhase.IMPORTING).finished(null)
        assertEquals(SpeechPreparationPhase.READY, ready.phase)
        assertNull(ready.message)
        val processing = R.string.audio_processing_failed

        assertEquals(R.string.recording_speaker_playing, recordingStatus(true, false, true, processing))
        assertEquals(R.string.recording_mic_busy, recordingStatus(true, true, true, processing))
        assertEquals(processing, recordingStatus(true, false, false, processing))
    }
}
