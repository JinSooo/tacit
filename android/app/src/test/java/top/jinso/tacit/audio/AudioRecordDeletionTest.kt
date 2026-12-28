package top.jinso.tacit.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.data.DeletionImpact
import top.jinso.tacit.data.ReviewedRecordDeletion
import top.jinso.tacit.sources.Sources
import java.util.concurrent.CompletableFuture
import java.util.concurrent.RejectedExecutionException

class AudioRecordDeletionTest {
    @Test fun aRejectedSubmissionReleasesTheDeletionAndKeepsTheFailure() {
        val error = RejectedExecutionException()
        var releases = 0
        val thrown = assertThrows(RejectedExecutionException::class.java) {
            runAudioDeletion<Unit>({ releases++ }) { throw error }
        }
        assertSame(error, thrown)
        assertEquals(1, releases)
    }

    @Test fun cancellingTheUiWaitDoesNotReleaseOrCancelTheWorker() {
        for (succeeds in listOf(true, false)) {
            val work = CompletableFuture<Unit>()
            var releases = 0
            val waiting = runAudioDeletion({ releases++ }) { work }
            assertTrue(waiting.cancel(false))
            assertEquals(0, releases)
            assertTrue(if (succeeds) work.complete(Unit) else work.completeExceptionally(UnknownAudioRange("missing range")))
            assertEquals(1, releases)
        }
    }

    @Test fun deletingHistoryUsesOnlyTheExactRecordAndNeverTouchesCaptureControls() {
        val deleted = mutableListOf<ReviewedRecordDeletion>()
        val review = ReviewedRecordDeletion("old-record", Sources.AUDIO, DeletionImpact(setOf("edit"), null))
        val completed = CompletableFuture.completedFuture<RecordDeletionResult?>(RecordDeletionResult(2))
        val controller = AudioController(
            lazy { error("Historical deletion must not access the recording controls") },
            deleteHistoryAudio = { request, _ ->
                deleted += request
                completed
            },
        )

        assertSame(completed, controller.deleteAudioRecord(review) {})
        assertEquals(listOf(review), deleted)
    }
}
