package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.RecentOperation
import top.jinso.tacit.data.SyncObservation

/**
 * Regression (2026-12-11 walkthrough): opening "删除最近录音" and closing it with 取消 put "删除最近录音" in 近期操作,
 * the same words as the action, so the list read as if audio had been deleted.
 */
class RecentOperationsListTest {
    @Test fun `opening a dialog never reads like doing what it offers`() {
        assertNotEquals(R.string.delete_recent_recordings, observationLabel(DiagnosticButton.RECENT_DELETE_OPEN))
        assertEquals(R.string.diagnostic_opened_recent_delete, observationLabel(DiagnosticButton.RECENT_DELETE_OPEN))
        assertNotEquals(R.string.activity_delete, observationLabel(DiagnosticButton.SEGMENT_DELETE_OPEN))
        assertNotEquals(R.string.activity_rewrite, observationLabel(DiagnosticButton.SEGMENT_REWRITE_OPEN))
        val opens = DiagnosticButton.entries.filter { it.wire.endsWith(".open") }
        val confirms = DiagnosticButton.entries.filter { it.wire.endsWith(".confirm") }.map(::observationLabel).toSet()
        opens.forEach { assertEquals("${it.wire} shares a label with a confirmation", false, observationLabel(it) in confirms) }
    }

    @Test fun `neighbouring repeats merge into one line with the newest time, others stay apart`() {
        val events = listOf(
            RecentOperation(500, SyncObservation.SUCCEEDED, "a"),
            RecentOperation(400, SyncObservation.SUCCEEDED, "b"),
            RecentOperation(300, SyncObservation.SUCCEEDED, "c"),
            RecentOperation(200, DiagnosticButton.RECENT_DELETE_OPEN, "d"),
            RecentOperation(100, SyncObservation.SUCCEEDED, "e"),
        )

        val groups = groupRecentOperations(events)

        assertEquals(listOf("a" to 3, "d" to 1, "e" to 1), groups.map { it.latest.id to it.count })
    }
}
