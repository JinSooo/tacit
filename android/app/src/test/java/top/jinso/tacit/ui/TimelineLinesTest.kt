package top.jinso.tacit.ui

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.items
import top.jinso.tacit.sync.objects
import java.io.File
import java.time.LocalDate
import java.time.ZoneId

/** 手机时间线按共享样例铺行：新的在上面，折叠行点开后几段淡显地接在下面。 */
class TimelineLinesTest {
    private val fixture = JSONObject(File("../../schema/fixtures/timeline-quiet-focus.json").readText())
    private val day = LocalDate.parse("2026-11-03")
    private val entries = fixture.getJSONArray("cases").getJSONObject(0).getJSONArray("segments").objects().items()
        .map { PhoneTimelineEntry.Shared(LocalTimelineItem(day, it), emptyList(), emptySet()) }
        .sortedByDescending { it.start }

    private val zone = ZoneId.of("Asia/Taipei")
    private val groups = readingGroups(entries, day, zone)

    private fun describe(lines: List<TimelineLine>) = lines.map {
        when (it) {
            is TimelineLine.Activity -> "activity:" + it.group.members.size
            is TimelineLine.Fold -> "fold:" + it.entries.joinToString(",") { e -> e.segment.item.id } + if (it.open) ":open" else ""
            is TimelineLine.Row -> (it.entry as PhoneTimelineEntry.Shared).segment.item.id + (if (it.dim) ":dim" else "") + (if (it.focus) ":focus" else "")
        }
    }

    @Test
    fun readingOrdersLatestResultsAndExpandsAcrossMidnightWithOriginalKeys() {
        val fixture = JSONObject(File("../../schema/fixtures/timeline-reading.json").readText())
        val zone = ZoneId.of(fixture.getString("zone"))
        val all = fixture.getJSONArray("items").objects().items().map {
            PhoneTimelineEntry.Shared(LocalTimelineItem(it.start.atZone(zone).toLocalDate(), it), emptyList(), emptySet())
        }
        val days = fixture.getJSONObject("days")
        for (key in days.keys()) {
            val date = LocalDate.parse(key)
            val groups = readingGroups(all, date, zone)
            val rows = days.getJSONArray(key)
            val expected = (0 until rows.length()).map { index ->
                val ids = rows.getJSONArray(index)
                (0 until ids.length()).map(ids::getString)
            }
            assertEquals(expected, groups.map { group -> group.members.map { (it as PhoneTimelineEntry.Shared).segment.item.id } })
            val activity = timelineLines(groups, emptySet(), date, zone).filterIsInstance<TimelineLine.Activity>()
                .single { (it.group.latest as PhoneTimelineEntry.Shared).segment.item.id == "after" }
            assertEquals(date.dayOfMonth == 11, activity.continued)
            val lines = timelineLines(groups, setOf(activity.key), date, zone)
            val start = lines.indexOfFirst { it.key == activity.key } + 1
            assertEquals(listOf("projected-2026-05-10/before", "projected-2026-05-11/after"), lines.drop(start).take(2).map { it.key })
        }
    }

    @Test
    fun foldedRunsSitAtTheirNewestFirstPosition() {
        val lines = timelineLines(groups, emptySet(), day, zone)
        assertEquals(listOf("s6", "s5:dim", "f1:focus", "s4", "fold:s3,s2,s1"), describe(lines))
        val fold = lines.last() as TimelineLine.Fold
        assertEquals("2026-11-03|fold-projected-2026-11-03/s1", fold.key)
    }

    @Test
    fun openFoldShowsItsSegmentsDimmedUnderTheRow() {
        val key = "2026-11-03|fold-projected-2026-11-03/s1"
        assertEquals(listOf("s6", "s5:dim", "f1:focus", "s4", "fold:s3,s2,s1:open", "s3:dim", "s2:dim", "s1:dim"),
            describe(timelineLines(groups, setOf(key), day, zone)))
    }

    @Test
    fun foldedCopyMatchesTheFixtureTemplates() {
        val rules = fixture.getJSONObject("rules")
        fun fill(template: String) = template.replace("{count}", "3")
        assertEquals(fill(rules.getString("folded_copy_zh")), TestStrings(AppLang.ZH).text(R.string.minor_items_count, "3"))
        assertEquals(fill(rules.getString("folded_copy_en")), TestStrings(AppLang.EN).text(R.string.minor_items_count, "3"))
    }
}
