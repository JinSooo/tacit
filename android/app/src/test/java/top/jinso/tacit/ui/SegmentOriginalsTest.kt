package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.TimelineOriginal
import java.time.Instant

class SegmentOriginalsTest {
    private data class Original(val id: String, val source: String)

    // 2026-11-25: an AI-session segment opened on a long screen-read block; the conversation sat far below it.
    @Test fun conversationsComeBeforeFoldedScreenRecords() {
        val records = listOf(Original("s1", "mac.screen"), Original("c1", "claude_code.session"),
            Original("b1", "mac.browser"), Original("w1", "mac.wechat"))
        val (main, backdrop) = splitBackdrop(records, hasOtherMain = false) { it.source }
        assertEquals(listOf("c1", "w1"), main.map { it.id })
        assertEquals(listOf("s1", "b1"), backdrop.map { it.id })
    }

    @Test fun skeletonOnlySegmentListsItsRecordsUnlessThePhoneRecordedTheConversation() {
        val records = listOf(Original("s1", "mac.screen"), Original("a1", "mac.app"))
        assertEquals(records to emptyList<Original>(), splitBackdrop(records, hasOtherMain = false) { it.source })
        assertEquals(emptyList<Original>() to records, splitBackdrop(records, hasOtherMain = true) { it.source })
    }

    @Test fun screenFragmentsJoinIntoReadableLines() {
        val body = "Code\nTacit\nDone\n这一行是屏幕上读到的一整句比较长的文字内容\n13m\n30m"
        assertEquals("Code · Tacit · Done\n这一行是屏幕上读到的一整句比较长的文字内容\n13m · 30m", readingText(body, "mac.screen"))
        assertEquals(body, readingText(body, "claude_code.session"))
    }

    private fun recording(id: String, start: String, end: String, body: String) = TimelineOriginal(id, "mac.audio",
        "对话 · ${start.substring(11, 16)}–${end.substring(11, 16)} · 我、对方", body,
        Instant.parse("$start+08:00"), end = Instant.parse("$end+08:00"))
    private fun segment(original: TimelineOriginal, title: String, description: String, draft: Boolean) = TimelineItem(
        "event", original.start, title, description, listOf(original.source), setOf("mac"), setOf(original.id), draft = draft,
        end = original.end, activeSeconds = 60.0)

    // 2026-12-17 (user report): a one-minute recording opened with its source, time and only sentence written two or three times.
    @Test fun aShortRecordingSaysItsSourceTimeAndWordsOnce() {
        val bus = recording("bus", "2030-03-05T07:12:02", "2030-03-05T07:13:01",
            "[07:12:02] 我：那个是几点的车呀？\n[07:12:14] 我：我看看，几点的车来着？\n[07:12:26] 对方：啊，我忘了。")
        val item = segment(bus, "一场对话", "我看看，几点的车来着？", draft = true)
        val blocks = originalBlocks(listOf(bus))
        assertEquals(blocks.single(), headingBlock(item, blocks, hasPhoneConversation = false))
        assertTrue(repeatsOriginals(item, blocks))
        // Both views would read the same, so there is nothing to switch to.
        val shown = syncedParagraphs(listOf(bus)).readingTexts()
        assertEquals(listOf("那个是几点的车呀？我看看，几点的车来着？", "啊，我忘了。"), shown)
        assertFalse(readingDropsWords(listOf(bus.body), shown))
        assertTrue(readingDropsWords(listOf("[07:12:00] 我：嗯。\n" + bus.body), shown))
        // A written summary is not a quote, and a phone conversation in the segment keeps every source named.
        assertFalse(repeatsOriginals(item.copy(title = "问末班车时间", description = "没人记得末班车时间。", draft = false), blocks))
        assertNull(headingBlock(item, blocks, hasPhoneConversation = true))
        assertFalse(repeatsOriginals(item, emptyList()))
    }

    @Test fun aNoteIsItsOwnDescriptionAndALongSessionSaysWhenItStarted() {
        val note = TimelineOriginal("note", "manual.note", "换车", "先租两个月再决定。", Instant.parse("2030-03-05T04:30:00Z"))
        val written = segment(note, "换车", "先租两个月再决定。", draft = false)
        assertTrue(repeatsOriginals(written, originalBlocks(listOf(note))))
        assertEquals(note, headingBlock(written, originalBlocks(listOf(note)), false)?.first)
        assertNull(headingBlock(written.copy(title = "打算换车"), originalBlocks(listOf(note)), false))
        val session = note.copy(id = "session", source = "codex.session", title = "Codex · 灯塔 · 查白屏")
        assertEquals(session, headingBlock(written, originalBlocks(listOf(session)), false)?.first)
        val later = written.copy(start = note.start.plusSeconds(3600))
        assertNull(headingBlock(later, originalBlocks(listOf(session)), false))
    }

    @Test fun oneConversationCutAtItsSilencesReadsAsOne() {
        val first = recording("a", "2030-03-05T06:20:00", "2030-03-05T06:24:00", "[06:20:12] 我：先把窗户关上。")
        val second = recording("b", "2030-03-05T06:28:00", "2030-03-05T06:33:00", "[06:28:20] 我：带子还在车上吗？\n[06:31:40] 我：我自己下去拿。")
        val chat = TimelineOriginal("w", "mac.wechat", "微信 · 许老师 · 我", "周四见", Instant.parse("2030-03-04T22:26:00Z"))
        val other = recording("c", "2030-03-05T06:44:00", "2030-03-05T06:45:00", "[06:44:00] 我：出门了。")
        val blocks = originalBlocks(listOf(first, chat, second, other))
        assertEquals(listOf(listOf("a", "b"), listOf("w"), listOf("c")), blocks.map { block -> block.records.map { it.id } })
        // Records the phone may edit keep a block, and their own actions, each.
        assertEquals(4, originalBlocks(listOf(first, chat, second, other)) { false }.size)
        // A minute of silence starts a new paragraph with its own clock, as in a recording made on the phone.
        val paragraphs = syncedParagraphs(blocks.first().records)
        assertEquals(listOf("先把窗户关上。", "带子还在车上吗？", "我自己下去拿。"), paragraphs.map { it.line.text })
        assertEquals(setOf(SPEAKER_ME), paragraphs.map { it.line.speaker }.toSet())
        assertEquals(Instant.parse("2030-03-04T22:31:40Z").toEpochMilli(), paragraphs.last().sentences.single().spokenAt)
    }

    @Test fun syncedClocksFollowThePhoneWhateverZoneTheComputerWasIn() {
        val start = Instant.parse("2030-03-05T15:58:30Z")
        // Recorded in UTC+8 over midnight; the first line kept came two minutes after the recording began.
        val times = spokenTimes("对话 · 23:58–00:03 · 我", start, "[00:00:30] 我：先关灯。\n没有时刻的一行\n[00:02:00] 我：走吧。")
        assertEquals(mapOf(0 to start.plusSeconds(120).toEpochMilli(), 2 to start.plusSeconds(210).toEpochMilli()), times)
        // The same moment recorded in Los Angeles.
        assertEquals(mapOf(0 to start.plusSeconds(120).toEpochMilli()), spokenTimes("对话 · 07:58–08:03 · 我", start, "[08:00:30] 我：先关灯。"))
        assertEquals(emptyMap<Int, Long>(), spokenTimes("展厅", start, "[00:00:30] 我：先关灯。"))
    }

    @Test fun wordsTheUserTypedAreNeverTidied() {
        val typed = recording("typed", "2030-03-05T07:12:00", "2030-03-05T07:13:00", "[07:12:02] 我：我我我先走。")
        assertEquals(listOf("我先走。"), syncedParagraphs(listOf(typed)).readingTexts())
        assertEquals(listOf("我我我先走。"), syncedParagraphs(listOf(typed.copy(previousLines = mapOf(0 to "我先走")))).readingTexts())
    }
}
