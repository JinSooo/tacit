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

/** 手机时间线按共享样例铺行：新的在上面，折叠行点开后几段淡显地接在下面。 */
class TimelineLinesTest {
    private val fixture = JSONObject(File("../../schema/fixtures/timeline-quiet-focus.json").readText())
    private val day = LocalDate.parse("2026-11-03")
    private val entries = fixture.getJSONArray("cases").getJSONObject(0).getJSONArray("segments").objects().items()
        .map { PhoneTimelineEntry.Shared(LocalTimelineItem(day, it), emptyList(), emptySet()) }
        .sortedByDescending { it.start }

    private fun describe(lines: List<TimelineLine>) = lines.map {
        when (it) {
            is TimelineLine.Fold -> "fold:" + it.entries.joinToString(",") { e -> e.segment.item.id } + if (it.open) ":open" else ""
            is TimelineLine.Row -> (it.entry as PhoneTimelineEntry.Shared).segment.item.id + (if (it.dim) ":dim" else "") + (if (it.focus) ":focus" else "")
        }
    }

    @Test
    fun foldedRunsSitAtTheirNewestFirstPosition() {
        val lines = timelineLines(entries, emptySet(), "2026-11-03")
        assertEquals(listOf("s6", "s5:dim", "f1:focus", "s4", "fold:s3,s2,s1"), describe(lines))
        val fold = lines.last() as TimelineLine.Fold
        assertEquals("2026-11-03|fold-projected-2026-11-03/s1", fold.key)
        assertEquals(java.time.Instant.parse("2026-11-03T01:06:00Z"), fold.start)
        assertEquals(java.time.Instant.parse("2026-11-03T01:33:00Z"), fold.end)
    }

    @Test
    fun openFoldShowsItsSegmentsDimmedUnderTheRow() {
        val key = "2026-11-03|fold-projected-2026-11-03/s1"
        assertEquals(listOf("s6", "s5:dim", "f1:focus", "s4", "fold:s3,s2,s1:open", "s3:dim", "s2:dim", "s1:dim"),
            describe(timelineLines(entries, setOf(key), "2026-11-03")))
    }

    @Test
    fun foldedCopyMatchesTheFixtureTemplates() {
        val rules = fixture.getJSONObject("rules")
        fun fill(template: String) = template.replace("{start}", "09:06").replace("{end}", "09:33").replace("{count}", "3")
        assertEquals(fill(rules.getString("folded_copy_zh")), TestStrings(AppLang.ZH).text(R.string.minor_items_summary, "09:06", "09:33", "3"))
        assertEquals(fill(rules.getString("folded_copy_en")), TestStrings(AppLang.EN).text(R.string.minor_items_summary, "09:06", "09:33", "3"))
    }
}
