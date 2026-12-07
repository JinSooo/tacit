package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.sync.TimelineDay
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.TimelineSnapshot
import top.jinso.tacit.sync.localDays
import top.jinso.tacit.sync.timelineRange
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

class AudioConversationRowsTest {
    private fun record(id: String, start: Long, sensitivity: String = "normal") =
        HistoryRecord(id, "android.audio", "对话", "内容", start, start + 1000, null, sensitivity, null, 0)
    private fun scene(id: String, start: Long, vararg recordIds: String) =
        AudioConversation(id, start, start + 5000, listOf("clip-$id"), recordIds.toList())

    @Test fun aPrivateCorrectionMovesOnlyItsRecordToThePrivateRow() {
        val a = record("a", 1000)
        val b = record("b", 2000)
        val privateCorrection = record("a-fix", 3000, "private")
        val records = mapOf(a.id to a.withCorrectionPrivacy(privateCorrection), b.id to b.withCorrectionPrivacy(null))
        val rows = audioConversationRows(listOf(scene("s", 1000, "a", "b")), records)
        assertEquals(listOf(listOf("a") to true, listOf("b") to false).sortedBy { it.second },
            rows.map { row -> row.records.map { it.id } to row.private }.sortedBy { it.second })
        // A normal correction cannot make a private original public.
        assertEquals("private", record("p", 1000, "private").withCorrectionPrivacy(record("p-fix", 2000)).sensitivity)
    }

    @Test fun savedAudioWithoutTranscriptionStillHasAVisibleRow() {
        val scene = AudioConversation(
            id = "pending",
            start = 1000,
            end = 181_000,
            clipIds = listOf("clip-pending"),
            recordIds = emptyList(),
            audioAvailable = true,
            userConfirmed = true,
            transcribePending = true,
        )
        val rows = audioConversationRows(listOf(scene), emptyMap())
        assertEquals(1, rows.size)
        val row = rows.single()
        assertEquals("pending", row.key)
        assertEquals("pending", row.conversationId)
        assertEquals(181_000L, row.end)
        assertTrue(row.records.isEmpty())
        assertTrue(row.audioAvailable)
        assertTrue(row.userConfirmed)
        assertTrue(row.transcribePending)
    }

    @Test fun privateTextNeverJoinsNormalConversationPreview() {
        val normal = record("normal", 2000)
        val private = record("private", 1000, "private")
        val rows = audioConversationRows(listOf(scene("same", 1000, "normal", "private")),
            listOf(normal, private).associateBy { it.id })
        assertEquals(2, rows.size)
        assertEquals(listOf(private), rows.single { it.private }.records)
        assertEquals(listOf(normal), rows.single { !it.private }.records)
        assertEquals(2, rows.map { it.key }.distinct().size)
    }

    @Test fun onlyFullyProjectedConversationsAreHidden() {
        val first = record("first", 1000)
        val second = record("second", 1500)
        val rows = audioConversationRows(listOf(scene("phone", 1000, first.id, second.id), scene("pending", 3000)),
            listOf(first, second).associateBy { it.id })
        assertEquals(rows, undisplayedConversations(rows, setOf(first.id)))
        assertEquals(listOf("pending"), undisplayedConversations(rows, setOf(first.id, second.id)).map { it.key })
    }

    @Test fun localConversationReappearsOnItsLocalDayWhenACachedDraftExpires() {
        val third = LocalDate.parse("2026-12-03")
        val fourth = third.plusDays(1)
        val taipei = ZoneId.of("Asia/Taipei")
        val tokyo = ZoneId.of("Asia/Tokyo")
        val start = Instant.parse("2026-12-03T14:45:00Z")
        val range = third.timelineRange(taipei)
        val recorded = record("overlapping-record", start.toEpochMilli())
        val pending = record("local-only", start.plusSeconds(3600).toEpochMilli())
        val rows = audioConversationRows(listOf(scene("covered", recorded.start, recorded.id), scene("local", pending.start, pending.id)),
            listOf(recorded, pending).associateBy { it.id })
        val draft = TimelineItem("segment", start, "展览", "", emptyList(), setOf("phone"), setOf(recorded.id), draft = true)
        val snapshot = TimelineSnapshot(mapOf(third to TimelineDay(null, emptyList(), listOf(draft), range)))

        val visible = snapshot.localDays(range.end.minusSeconds(1), tokyo)
        assertEquals(setOf(third), visible.keys)
        assertEquals(setOf(fourth), localConversationDays(rows, visible, tokyo).keys)
        val expired = snapshot.localDays(range.end, tokyo)
        val local = localConversationDays(rows, expired, tokyo)
        assertEquals("covered", local.getValue(third).single().conversationId)
        assertEquals("local", local.getValue(fourth).single().conversationId)
        assertEquals(setOf(third), localConversationDays(rows, expired, taipei).keys)
    }

    // 回归（2026-11-24 审查第 5 条）
    @Test fun mergedAndSplitProjectionCanOpenTheEntireLocalConversation() {
        val first = record("first", 1000)
        val second = record("second", 1500)
        val private = record("private", 2000, "private")
        val rows = audioConversationRows(listOf(scene("phone", 1000, first.id, second.id, private.id)),
            listOf(first, second, private).associateBy { it.id })
        assertEquals(listOf("phone:private"), undisplayedConversations(rows, setOf(first.id, second.id)).map { it.key })
        for (ids in listOf(setOf(first.id, second.id, "mac"), setOf(first.id), setOf(second.id))) {
            assertEquals(listOf(first, second), matchingLocalConversations(rows, ids).single().records)
        }
        assertTrue(matchingLocalConversations(rows, setOf("mac", private.id)).isEmpty())
    }

    @Test fun newestConversationsComeFirstAndDeletedRecordsAreOmitted() {
        val earlier = record("earlier", 1100)
        val later = record("later", 1200)
        val rows = audioConversationRows(listOf(scene("old", 1000, "later", "deleted", "earlier"), scene("new", 3000)),
            listOf(earlier, later).associateBy { it.id })
        assertEquals(listOf(3000L, 1100L), rows.map { it.start })
        assertEquals(listOf(earlier, later), rows.last().records)
    }
}
