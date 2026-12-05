package top.jinso.tacit.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import top.jinso.tacit.R

class RecordingProblemTest {
    @Test fun processingSuccessLeavesTheSaveFailureUntilTheNextSuccessfulWrite() {
        val saveFailed = R.string.recording_save_failed
        val processingFailed = R.string.audio_processing_failed

        val afterWrite = recordingProblemAfter(null, saveFailed, failed = true)
        val afterDrain = recordingProblemAfter(afterWrite, processingFailed, failed = false)
        assertEquals(saveFailed, afterDrain)
        assertNull(recordingProblemAfter(afterDrain, saveFailed, failed = false))
    }

    @Test fun aNewProcessingFailureReplacesTheSaveFailureAndSurvivesASuccessfulWrite() {
        val saveFailed = R.string.recording_save_failed
        val processingFailed = R.string.audio_processing_failed

        val afterDrain = recordingProblemAfter(saveFailed, processingFailed, failed = true)
        val afterWrite = recordingProblemAfter(afterDrain, saveFailed, failed = false)
        assertEquals(processingFailed, afterWrite)
        assertNull(recordingProblemAfter(afterWrite, processingFailed, failed = false))
    }
}
