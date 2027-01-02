package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.CallAudioWarning
import top.jinso.tacit.audio.OwnWords
import top.jinso.tacit.audio.UntranscribedInfo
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

    @Test fun aDayOutsideTheLoadedRangeCanBePickedButCannotExposeUnloadedRows() {
        val zone = ZoneId.of("America/New_York")
        val today = LocalDate.parse("2026-03-08")
        val past = today.minusDays(8)
        val start = past.atStartOfDay(zone).toInstant().toEpochMilli()
        val rows = phoneConversationRows(emptyList(), mapOf("past" to record("past", start).copy(body = "")))
        val window = RecordingWindow(today, zone)
        val days = LocalConversationDays(rows, zone, window = window)
        assertTrue(past in days.byStart)
        assertFalse(days.ready(past))
        assertTrue(days.entries(past, null, setOf("past"), null, "android").isEmpty())
        assertTrue(days.ready(today.minusDays(1)))
        assertTrue(days.ready(today.plusDays(1)))
        assertFalse(window.shows(today, ZoneId.of("UTC")))
        assertFalse(window.includes(today.plusDays(3), zone))
        val bound = today.plusDays(3).atStartOfDay(zone).toInstant().toEpochMilli()
        val row = rows.single()
        assertTrue(window.needsText(row.copy(start = bound - 1, end = bound + 2)))
        assertFalse(window.needsText(row.copy(start = bound, end = bound + 2)))
        // The date index uses the start even if an imported clock moved backwards.
        assertTrue(window.copy(linked = past).needsText(row.copy(start = start, end = start - 1)))
    }

    @Test fun theRecordingHintStaysWithTheSameConversationWhenTextArrives() {
        val meeting = scene("meeting", 1000, "one").copy(callWarning = CallAudioWarning.NoPlayback)
        val normal = scene("ordinary", 8000, "two")
        for (records in listOf(emptyMap(), mapOf("one" to record("one", 1000), "two" to record("two", 8000)))) {
            val rows = audioConversationRows(listOf(meeting, normal), records)
            assertEquals(CallAudioWarning.NoPlayback, rows.single { it.conversationId == meeting.id }.callWarning)
            assertNull(rows.single { it.conversationId == normal.id }.callWarning)
        }
    }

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

    @Test fun theUsersOwnWordsAreARowWhereTheyWereSaidUntilTheConversationHasText() {
        val start = Instant.parse("2026-04-08T07:00:00Z").toEpochMilli()
        val midnight = Instant.parse("2026-04-09T00:00:00Z").toEpochMilli()
        fun waiting(id: String, vararg words: OwnWords) = AudioConversation(id, start, midnight + 600_000, listOf("clip-$id"),
            emptyList(), hasUntranscribedClips = true, untranscribedClipIds = listOf("clip-$id"),
            untranscribedInfo = UntranscribedInfo(start, 4_000, UntranscribedInfo.State.WAITING, words.toList()))
        // Others had been talking for hours when the user spoke just after midnight.
        val said = waiting("said", OwnWords(midnight + 60_000, midnight + 63_000, "我一会儿去取快递。"),
            OwnWords(midnight + 90_000, midnight + 91_000, "嗯。"))
        val days = LocalConversationDays(audioConversationRows(listOf(said, waiting("filler", OwnWords(start, start + 1_000, "嗯，好。")),
            waiting("silent")), emptyMap()), ZoneId.of("UTC"))

        val row = days.byStart.values.flatten().single()
        assertEquals(LocalDate.of(2026, 4, 9), days.byStart.keys.single())
        assertEquals(midnight + 60_000 to midnight + 91_000, row.start to row.end)
        assertEquals("我一会儿去取快递。", row.untranscribedInfo!!.ownWords.excerpt())
        assertEquals("the rest stays with the untranscribed recordings", setOf("said"), days.withOwnWords(emptyMap(), null))
        val entry = days.entries(LocalDate.of(2026, 4, 9), null, emptySet(), null, "android").single()
        assertNull("nothing here can be rewritten or deleted as a record", entry.editableActivity(emptySet(), emptySet()))

        val text = audioConversationRows(listOf(said.copy(recordIds = listOf("a"))), mapOf("a" to record("a", start)))
        val published = LocalConversationDays(text, ZoneId.of("UTC"))
        assertEquals(listOf("a"), published.byStart.values.flatten().single().records.map { it.id })
        assertTrue(published.withOwnWords(emptyMap(), null).isEmpty())
    }

    /** 2026-12-18: a computer in the same room told the conversation in full, and the phone repeated a line of it beside that. */
    @Test fun wordsAComputerAlsoHeardDoNotRepeatBesideItsRow() {
        val start = Instant.parse("2026-04-08T07:00:00Z").toEpochMilli()
        val date = LocalDate.of(2026, 4, 8)
        val said = AudioConversation("said", start, start + 7_200_000, listOf("clip"), emptyList(), hasUntranscribedClips = true,
            untranscribedInfo = UntranscribedInfo(start, 6_000, UntranscribedInfo.State.WAITING, listOf(
                OwnWords(start + 60_000, start + 63_000, "展柜放在窗边就好。"),
                OwnWords(start + 7_000_000, start + 7_003_000, "我一会儿去取快递。"))))
        val days = LocalConversationDays(audioConversationRows(listOf(said), emptyMap()), ZoneId.of("UTC"))
        fun on(device: String?, source: String, minutes: Long): Pair<String?, Set<String>> {
            val item = TimelineItem("mac", Instant.ofEpochMilli(start), "布置展览", "", listOf("claude_code.session", source), setOf("mac-1"),
                setOf("remote"), end = Instant.ofEpochMilli(start + minutes * 60_000))
            val day = LocalTimelineDay(null, listOf(LocalTimelineItem(date, item)))
            val row = days.entries(date, day, emptySet(), device, "android").filterIsInstance<PhoneTimelineEntry.Local>().singleOrNull()?.row
            return row?.untranscribedInfo?.ownWords?.joinToString("") { it.text } to days.withOwnWords(mapOf(date to day), device)
        }
        val both = "展柜放在窗边就好。我一会儿去取快递。"
        assertEquals("only what the computer missed", "我一会儿去取快递。" to setOf("said"), on(null, "mac.audio", 30))
        assertEquals("the recording stays with the untranscribed ones", null to emptySet<String>(), on(null, "mac.audio", 120))
        assertEquals("watch transcripts do not hide the phone’s own words", both to setOf("said"), on(null, "watch.audio", 120))
        assertEquals("a computer that was not listening", both to setOf("said"), on(null, "mac.screen", 120))
        assertEquals("its row is filtered out", both to setOf("said"), on("android", "mac.audio", 120))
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
        val local = LocalConversationDays(rows, tokyo).byStart
        assertEquals(setOf(third, fourth), local.keys)
        for (projection in listOf(visible, expired)) {
            val merged = phoneTimelineEntries(local.getValue(third), projection[third], setOf(recorded.id, pending.id))
            assertEquals("covered", (merged.single() as PhoneTimelineEntry.Local).row.conversationId)
        }
        assertEquals("local", local.getValue(fourth).single().conversationId)
        assertEquals(setOf(third), LocalConversationDays(rows, taipei).byStart.keys)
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

    @Test fun afterMidnightTheMixedDetailOpensTheSamePhoneConversationWithoutMovingIt() {
        val zone = ZoneId.of("Asia/Taipei")
        val date = LocalDate.of(2030, 5, 2)
        val midnight = date.atStartOfDay(zone).toInstant()
        val first = record("before", midnight.minusSeconds(60).toEpochMilli())
        val continuation = record("after", midnight.plusSeconds(90).toEpochMilli())
        val hidden = record("private", continuation.start, "private")
        val records = listOf(first, continuation, hidden).associateBy { it.id }
        val rows = phoneConversationRows(listOf(scene("night", first.start, first.id, continuation.id, hidden.id)), records)
        val local = LocalConversationDays(rows, zone)
        fun segment(id: String, second: Long, vararg roots: String) = LocalTimelineItem(date,
            TimelineItem(id, midnight.plusSeconds(second), "排练", "", emptyList(), setOf("android", "mac"), roots.toSet()))
        val day = LocalTimelineDay(null, listOf(
            segment("earlier", 60, continuation.id, "mac-d"),
            segment("matching", 90, continuation.id, hidden.id, "mac-b"),
            segment("other", 120, "other-phone", "mac-c"),
            segment("old", 180, first.id, "mac-a"),
        ))
        fun entries(device: String?) = local.entries(date, day, records.keys, device, "android")
        val shared = entries(null).filterIsInstance<PhoneTimelineEntry.Shared>().associateBy { it.segment.item.id }
        assertEquals(listOf(first, continuation), shared.getValue("matching").localRows.single().records)
        assertEquals(setOf("mac-b"), shared.getValue("matching").remoteRoots)
        assertTrue(shared.getValue("earlier").localRows.isEmpty())
        assertTrue(shared.getValue("other").localRows.isEmpty())
        assertTrue(shared.getValue("old").localRows.isEmpty())
        assertEquals(listOf(hidden), entries(null).filterIsInstance<PhoneTimelineEntry.Local>().single().row.records)
        val previous = local.entries(date.minusDays(1), null, records.keys, null, "android")
        assertEquals(listOf(first, continuation), (previous.single() as PhoneTimelineEntry.Local).row.records)
        val mixed = local.groupsFor(date, mapOf(date to day), records.keys, null, "android", zone)
        assertEquals(1, mixed.flatMap { it.members }.filterIsInstance<PhoneTimelineEntry.Local>().size)
        val offline = local.groupsFor(date, emptyMap(), records.keys, null, "android", zone)
        val continued = offline.single { it.start < midnight }
        assertEquals(previous.single(), continued.latest)
        assertTrue(local.groupsFor(date, emptyMap(), records.keys, "mac", "android", zone).isEmpty())
        assertTrue(entries("mac").filterIsInstance<PhoneTimelineEntry.Shared>().all { it.localRows.isEmpty() })
        assertEquals(1, entries("android").filterIsInstance<PhoneTimelineEntry.Shared>().sumOf { it.localRows.size })
    }

    @Test fun filteringKeepsTheVisibleLocalConversationAndNeverTreatsItsRootAsRemote() {
        val date = LocalDate.of(2030, 5, 1)
        val zone = ZoneId.of("UTC")
        val start = date.atStartOfDay(zone).toInstant()
        val phoneRecord = record("phone", start.toEpochMilli())
        val rows = audioConversationRows(listOf(scene("phone", phoneRecord.start, phoneRecord.id)), mapOf(phoneRecord.id to phoneRecord))
        val item = TimelineItem("mix", start, "展览", "", emptyList(), setOf("android", "mac"),
            setOf(phoneRecord.id, "mac"))
        val day = LocalTimelineDay(null, listOf(LocalTimelineItem(date, item)))
        val mac = LocalConversationDays(rows, zone).entries(date, day, setOf(phoneRecord.id), "mac", "android")
            .filterIsInstance<PhoneTimelineEntry.Shared>().single()
        assertTrue(mac.localRows.isEmpty())
        assertEquals(setOf("mac"), mac.remoteRoots)
    }
}
