package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.LocalTimelineItem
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

    @Test fun deviceMenuCountsTheLocalPhoneOnceAndIncludesDevicesOnMixedDrafts() {
        val rows = audioConversationRows(listOf(scene("s", 1000, "a")), mapOf("a" to record("a", 1000)))
        fun projection(vararg devices: String): LocalTimelineDay {
            val item = TimelineItem("draft", Instant.EPOCH, "展览", "", emptyList(), devices.toSet(), emptySet(), draft = true)
            return LocalTimelineDay(null, listOf(LocalTimelineItem(LocalDate.of(2026, 4, 8), item)))
        }
        assertEquals(listOf("android"), phoneTimelineDevices(rows, projection("android-paired"), "android"))
        assertEquals(listOf("android", "mac"), phoneTimelineDevices(rows, projection("mac-one"), "android"))
        assertEquals(listOf("android", "mac"), phoneTimelineDevices(emptyList(), projection("android-paired", "mac-one"), "android"))
    }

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

    @Test fun localConversationSurvivesBeforeAndAfterItsCachedDraftExpires() {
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
        val expired = snapshot.localDays(range.end, tokyo)
        assertTrue(expired.isEmpty())
        val local = localConversationDays(rows, tokyo)
        assertEquals(setOf(third, fourth), local.keys)
        for (projection in listOf(visible, expired)) {
            val merged = phoneTimelineEntries(local.getValue(third), projection[third], setOf(recorded.id, pending.id))
            assertEquals("covered", (merged.single() as PhoneTimelineEntry.Local).row.conversationId)
        }
        assertEquals("local", local.getValue(fourth).single().conversationId)
        assertEquals(setOf(third), localConversationDays(rows, taipei).keys)
    }

    @Test fun mixedSegmentOpensTheWholePublicConversationAndNeverReadsThePrivateRootRemotely() {
        val first = record("first", 1000)
        val second = record("second", 1500)
        val private = record("private", 2000, "private")
        val rows = audioConversationRows(listOf(scene("phone", 1000, first.id, second.id, private.id)),
            listOf(first, second, private).associateBy { it.id })
        val item = TimelineItem("segment", Instant.ofEpochMilli(1000), "展览", "", emptyList(), setOf("phone", "mac"),
            setOf(first.id, private.id, "mac"))
        val day = LocalTimelineDay(null, listOf(LocalTimelineItem(LocalDate.of(2030, 5, 1), item)))

        val entries = phoneTimelineEntries(rows, day, setOf(first.id, second.id, private.id))
        assertEquals(listOf(private), entries.filterIsInstance<PhoneTimelineEntry.Local>().single().row.records)
        val shared = entries.filterIsInstance<PhoneTimelineEntry.Shared>().single()
        assertEquals(listOf(first, second), shared.localRows.single().records)
        assertEquals(setOf("mac"), shared.remoteRoots)
    }

    @Test fun filteringKeepsTheVisibleLocalConversationAndNeverTreatsItsRootAsRemote() {
        val phoneRecord = record("phone", 1000)
        val rows = audioConversationRows(listOf(scene("phone", 1000, phoneRecord.id)), mapOf(phoneRecord.id to phoneRecord))
        val item = TimelineItem("mix", Instant.ofEpochMilli(1000), "展览", "", emptyList(), setOf("android", "mac"),
            setOf(phoneRecord.id, "mac"))
        val day = LocalTimelineDay(null, listOf(LocalTimelineItem(LocalDate.of(2030, 5, 1), item)))
        val mac = visiblePhoneTimelineEntries(rows, day, setOf(phoneRecord.id), "mac", "android")
            .filterIsInstance<PhoneTimelineEntry.Shared>().single()
        assertTrue(mac.localRows.isEmpty())
        assertEquals(setOf("mac"), mac.remoteRoots)
    }
}
