package top.jinso.tacit.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import top.jinso.tacit.R

class RecordingProblemTest {
    @Test fun missingRangesSurviveDiskRecoveryAndAStaleDismissalCannotHideNewLoss() {
        var disk: String? = null
        var full = true
        fun reopen() = AudioSaveGaps({ disk }, { check(!full); disk = it }).apply { load() }
        val gaps = reopen()
        gaps.failed(10_000, 40_000)
        gaps.failed(40_000, 47_000)
        assertEquals(listOf(AudioSaveGap(10_000, 47_000)), gaps.pending)
        full = false
        gaps.flush()
        val reopened = reopen()
        val seen = reopened.pending
        assertEquals(gaps.pending, seen)
        reopened.failed(70_000, 75_000)
        reopened.dismiss(seen)
        assertEquals(listOf(AudioSaveGap(70_000, 75_000)), reopen().pending)
        reopened.forget(74_000, 80_000)
        assertNull(disk)
    }

    @Test fun unreportedRepairsAndRemovalsApplyToTheOldFileButNeverToALaterFailure() {
        for (cleared in listOf(false, true)) {
            var disk: String? = null
            var offline = false
            fun open() = AudioSaveGaps({ check(!offline); disk }, { check(!offline); disk = it })
            open().failed(1000, 4000)
            val gaps = open()
            offline = true
            if (cleared) gaps.forget(1500, 3500) else gaps.restored(1500, 3500)
            gaps.failed(2000, 2500)
            assertEquals(listOf(AudioSaveGap(2000, 2500)), gaps.pending)
            offline = false
            gaps.flush()
            val expected = if (cleared) listOf(AudioSaveGap(2000, 2500))
                else listOf(AudioSaveGap(1000, 1500), AudioSaveGap(2000, 2500), AudioSaveGap(3500, 4000))
            assertEquals(expected, gaps.pending)
            assertEquals(expected, open().apply { load() }.pending)
        }
    }

    @Test fun processingSuccessLeavesTheSaveFailureUntilTheNextSuccessfulWrite() {
        val saveFailed = R.string.recording_save_failed
        val processingFailed = R.string.audio_processing_failed

        val afterWrite = recordingProblemAfter(null, saveFailed, failed = true)
        val afterDrain = recordingProblemAfter(afterWrite, processingFailed, failed = false)
        assertEquals(saveFailed, afterDrain)
        assertNull(recordingProblemAfter(afterDrain, saveFailed, failed = false))
    }

    @Test fun aProcessingFailureDoesNotHideTheSaveFailure() {
        val saveFailed = R.string.recording_save_failed
        val processingFailed = R.string.audio_processing_failed

        val afterFailedDrain = recordingProblemAfter(saveFailed, processingFailed, failed = true)
        assertEquals(saveFailed, afterFailedDrain)
        // A later successful drain must not clear it either; only a successful write does.
        val afterDrain = recordingProblemAfter(afterFailedDrain, processingFailed, failed = false)
        assertEquals(saveFailed, afterDrain)
        assertNull(recordingProblemAfter(afterDrain, saveFailed, failed = false))
    }

    @Test fun aProcessingFailureShowsOnceNothingWasLost() {
        val saveFailed = R.string.recording_save_failed
        val processingFailed = R.string.audio_processing_failed

        val afterDrain = recordingProblemAfter(null, processingFailed, failed = true)
        assertEquals(processingFailed, recordingProblemAfter(afterDrain, saveFailed, failed = false))
        assertEquals(saveFailed, recordingProblemAfter(afterDrain, saveFailed, failed = true))
        assertNull(recordingProblemAfter(afterDrain, processingFailed, failed = false))
    }
}
