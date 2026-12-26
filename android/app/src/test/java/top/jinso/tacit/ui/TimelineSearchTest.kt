package top.jinso.tacit.ui

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.TimelineOriginal
import java.time.Instant
import java.time.LocalDate

/** The phone also searches the computer timeline it already shows (2026-12-11), without listing a phone recording twice. */
class TimelineSearchTest {
    @Test fun aHistoryGapOnlyAppliesToTheCurrentComputerAndPairing() {
        val reader = SyncDestination("hub", "phone")
        assertEquals(true, searchHistoryPending(reader, "hub:phone"))
        assertEquals(false, searchHistoryPending(reader, "hub:previous"))
        assertEquals(false, searchHistoryPending(reader, "old:phone"))
        assertEquals(false, searchHistoryPending(null, "hub:phone"))
        assertEquals(false, searchHistoryPending(reader, null))
    }

    @Test fun aMissDescribesOnlyTheCurrentPhoneAndTheComputerItCanRead() {
        val reader = SyncDestination("hub", "phone")
        val pending = "hub:phone"
        assertEquals(R.string.search_history_incomplete, emptySearchText(reader, pending, upToDate = true))
        assertEquals(R.string.search_no_results, emptySearchText(reader.copy(hub = "new"), pending, upToDate = true))
        assertEquals(R.string.search_no_results, emptySearchText(null, pending, upToDate = false))
        assertNull(emptySearchText(reader, null, upToDate = false))
        assertEquals(R.string.search_no_results, emptySearchText(reader, null, upToDate = true))
    }

    private val day = LocalDate.parse("2026-12-11")
    private val earlier = LocalDate.parse("2026-12-09")

    private fun segment(id: String, at: String, title: String, description: String, records: Set<String>, date: LocalDate = day) =
        LocalTimelineItem(date, TimelineItem(id, Instant.parse(at), title, description, listOf("mac.wechat"), setOf("mac-1"), records))

    @Test fun anOpenSharedEditorCanOnlyKeepShowingTheSamePublicVersion() = runBlocking {
        val instant = "2026-12-11T08:00:00Z"
        val note = TimelineOriginal("a", "manual.note", "午后", "三楼展厅", Instant.parse(instant),
            cacheable = true, versionId = "a")
        val open = SharedTarget(SharedAction.EDIT, record = note)
        assertEquals(true, open.stillVisible(emptyMap()) { note })
        assertEquals(false, open.stillVisible(emptyMap()) { note.copy(cacheable = false) })
        assertEquals(false, open.stillVisible(emptyMap()) { note.copy(versionId = "new") })
        assertEquals(false, open.stillVisible(emptyMap()) { null })
        val part = segment("gallery", instant, "导览", "安排展位", setOf("a", "b"))
        val confirm = SharedTarget(SharedAction.DELETE, segment = part)
        fun days(item: LocalTimelineItem) = mapOf(day to LocalTimelineDay(null, listOf(item)))
        assertEquals(true, confirm.stillVisible(days(part)) { null })
        assertEquals(false, confirm.stillVisible(days(part.copy(item = part.item.copy(recordIds = setOf("b"))))) { null })
        assertEquals(false, confirm.stillVisible(emptyMap()) { null })
    }

    @Test fun `the original can be found even when its words are missing from the summary`() {
        val original = TimelineOriginal("r1", "manual.note", "展厅交接", "请在午后把蓝色风铃挂在入口。",
            Instant.parse("2026-12-11T08:00:00Z"), cacheable = true)
        val days = mapOf(day to LocalTimelineDay(null, listOf(
            segment("exhibit", original.start.toString(), "展览布置", "准备下周开幕。", setOf(original.id)))))
        val matches = mapOf(original.id to requireNotNull(original.matchingQuote("蓝色风铃")))
        val hits = findTimelineSegments(days, emptySet(), "蓝色风铃", matches)
        assertEquals(original.id, hits.single().original?.id)
        assertEquals(listOf("exhibit"), hits.map { it.segment?.item?.id })
        val quote = requireNotNull(hits.single().snippet)
        assertEquals("蓝色风铃", quote.text.substring(quote.highlight))
    }

    @Test fun `an untitled conversation is found and named by its quote`() {
        val talk = segment("talk", "2026-12-11T08:00:00Z", "一场对话", "下午三点去取花盆。", setOf("r1"))
        val days = mapOf(day to LocalTimelineDay(null, listOf(talk.copy(item = talk.item.copy(draft = true)))))
        val hit = findTimelineSegments(days, emptySet(), "花盆").single()
        assertEquals("下午三点去取花盆。", hit.title)
        assertEquals("花盆", hit.title.substring(requireNotNull(hit.titleMatch)))
        assertEquals("", hit.description)
        assertEquals(emptyList<TimelineSearchHit>(), findTimelineSegments(days, emptySet(), "一场对话"))
    }

    @Test fun `each original opens once and only current public text can match`() {
        val at = "2026-12-11T08:00:00Z"
        val original = TimelineOriginal("desk", "manual.note", "展馆风铃", "换上 BLUE Bell。", Instant.parse(at),
            previousLines = mapOf(0 to "旧版红铃"), cacheable = true)
        assertNull(original.matchingQuote("红铃"))
        assertNull(original.copy(cacheable = false).matchingQuote("风铃"))
        assertNull(original.copy(bodyExpired = true).matchingQuote("Blue"))
        assertNull(original.copy(source = "mac.screen").matchingQuote("Blue"))
        assertNull(requireNotNull(original.copy(source = "mac.browser").matchingQuote("风铃")).bodyRange)
        val mixed = segment("mixed", at, "Blue", "下周开幕", setOf("desk", "phone", "second"))
        val days = mapOf(day to LocalTimelineDay(null, listOf(mixed, segment("other", at, "另外", "", setOf("desk")))))
        val matches = mixed.item.recordIds.associateWith { requireNotNull(original.copy(id = it).matchingQuote("blue")) }
        val hits = findTimelineSegments(days, setOf("phone"), "blue", matches)
        assertEquals(listOf("desk", "second"), hits.map { it.original?.id })
        assertEquals(2, hits.distinctBy { it.resultKey }.size)
        assertEquals("BLUE", hits.first().snippet!!.let { it.text.substring(it.highlight) })
    }

    // 2026-12-17: results opened with "…11:06:52] 我：" and "[AI]", the stored form of a transcript and a session.
    @Test fun `a result quotes what was said, not how it is stored`() {
        val talk = TimelineOriginal("talk", "mac.audio", "对话 · 11:05–11:52 · 我、对方 1",
            "[11:05:10] 对方 1：包会不会太大？\n[11:06:52] 我：离线地图先按省下载。\n[11:16:16] 对方 1：行。",
            Instant.parse("2026-12-11T03:05:00Z"), cacheable = true)
        val found = requireNotNull(talk.matchingQuote("离线"))
        assertEquals("离线地图先按省下载。", found.snippet.text)
        assertEquals("离线", found.snippet.text.substring(found.snippet.highlight))
        assertEquals("离线", talk.body.substring(requireNotNull(found.bodyRange)))
        val session = talk.copy(source = "codex.session", body = "[我] 离线缓存放不下一个省\n\n[AI] 已改好。\n\n离线包也能续传了。")
        assertEquals("离线缓存放不下一个省", session.matchingQuote("离线")!!.snippet.text)
        val reply = session.matchingQuote("离线包")!!.snippet
        assertEquals("已改好。  离线包也能续传了。", reply.text)
        assertEquals("离线包", reply.text.substring(reply.highlight))
        // A speaker's name still matches, shown with the line it belongs to.
        assertEquals("对方", talk.matchingQuote("对方")!!.snippet.let { it.text.substring(it.highlight) })
    }

    @Test fun `finds what the home page shows, newest first, title or description, any case`() {
        val days = mapOf(
            day to LocalTimelineDay(null, listOf(
                segment("lighthouse", "2026-12-11T02:32:00Z", "和陈屿商量灯塔的发布时间", "安卓版下周三先发。", setOf("mac-r1")),
                segment("cache", "2026-12-11T05:12:00Z", "Raise the cache limit", "Offline maps now fit; Release next week.", setOf("mac-r2")),
                segment("bike", "2026-12-11T09:24:00Z", "周末骑行", "九点桥头见。", setOf("mac-r3")),
            )),
            earlier to LocalTimelineDay(null, listOf(
                segment("photos", "2026-12-09T08:13:00Z", "借到了码头照片", "可以扫描，但不能公开发布。", setOf("mac-r4"), earlier),
            )),
        )

        val hits = findTimelineSegments(days, emptySet(), "发布")
        assertEquals(listOf("lighthouse", "photos"), hits.map { it.segment?.item?.id })
        assertEquals("发布", hits[0].title.substring(hits[0].titleMatch!!))
        assertNull(hits[0].snippet)
        assertEquals("发布", hits[1].snippet!!.text.substring(hits[1].snippet!!.highlight))
        assertEquals(earlier, hits[1].date)
        assertEquals("projected-2026-12-09/photos", hits[1].entryKey)

        assertEquals(listOf("cache"), findTimelineSegments(days, emptySet(), "release").map { it.segment?.item?.id })
        assertEquals(emptyList<TimelineSearchHit>(), findTimelineSegments(days, emptySet(), "  "))
    }

    @Test fun `a segment made only of this phone's recordings is left to the conversation search`() {
        val days = mapOf(day to LocalTimelineDay(null, listOf(
            segment("phone-only", "2026-12-11T03:00:00Z", "和阿澄聊换车", "先租两个月。", setOf("phone-a")),
            segment("mixed", "2026-12-11T04:00:00Z", "换车和发布", "先租两个月，再定发布。", setOf("phone-a", "mac-r9")),
            segment("old-without-ids", "2026-12-11T05:00:00Z", "换车", "旧段没有记录编号。", emptySet()),
        )))

        assertEquals(listOf("old-without-ids", "mixed"),
            findTimelineSegments(days, setOf("phone-a"), "换车").map { it.segment?.item?.id })
    }
}
