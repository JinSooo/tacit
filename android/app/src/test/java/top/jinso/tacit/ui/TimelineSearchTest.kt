package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineItem
import java.time.Instant
import java.time.LocalDate

/** The phone also searches the computer timeline it already shows (2026-12-11), without listing a phone recording twice. */
class TimelineSearchTest {
    private val day = LocalDate.parse("2026-12-11")
    private val earlier = LocalDate.parse("2026-12-09")

    private fun segment(id: String, at: String, title: String, description: String, records: Set<String>, date: LocalDate = day) =
        LocalTimelineItem(date, TimelineItem(id, Instant.parse(at), title, description, listOf("mac.wechat"), setOf("mac-1"), records))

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
        assertEquals(listOf("lighthouse", "photos"), hits.map { it.segment.item.id })
        assertEquals("发布", hits[0].segment.item.title.substring(hits[0].titleMatch!!))
        assertNull(hits[0].snippet)
        assertEquals("发布", hits[1].snippet!!.text.substring(hits[1].snippet!!.highlight))
        assertEquals(earlier, hits[1].date)
        assertEquals("projected-2026-12-09/photos", hits[1].entryKey)

        assertEquals(listOf("cache"), findTimelineSegments(days, emptySet(), "release").map { it.segment.item.id })
        assertEquals(emptyList<TimelineSearchHit>(), findTimelineSegments(days, emptySet(), "  "))
    }

    @Test fun `a segment made only of this phone's recordings is left to the conversation search`() {
        val days = mapOf(day to LocalTimelineDay(null, listOf(
            segment("phone-only", "2026-12-11T03:00:00Z", "和阿澄聊换车", "先租两个月。", setOf("phone-a")),
            segment("mixed", "2026-12-11T04:00:00Z", "换车和发布", "先租两个月，再定发布。", setOf("phone-a", "mac-r9")),
            segment("old-without-ids", "2026-12-11T05:00:00Z", "换车", "旧段没有记录编号。", emptySet()),
        )))

        assertEquals(listOf("old-without-ids", "mixed"),
            findTimelineSegments(days, setOf("phone-a"), "换车").map { it.segment.item.id })
    }
}
