package top.jinso.tacit.ui

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.items
import top.jinso.tacit.sync.objects
import java.io.File

/** 零碎段折叠和专注块的显示规则，和 Mac 共用 schema/fixtures/timeline-quiet-focus.json。 */
class TimelineFoldTest {
    private val fixture = JSONObject(File("../../schema/fixtures/timeline-quiet-focus.json").readText())

    private fun rowsOf(items: List<TimelineItem>) =
        foldTimeline(items, { it.start }, { it.quiet }, { it.focus })

    @Test
    fun rowsFollowTheSharedFixture() {
        val cases = fixture.getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val items = case.getJSONArray("segments").objects().items()
            val expected = case.getJSONArray("rows").objects()
            val actual = rowsOf(items)
            val name = case.getString("name")
            assertEquals(name, expected.size, actual.size)
            expected.zip(actual).forEach { (want, got) ->
                when (want.getString("type")) {
                    "folded" -> {
                        got as TimelineDisplayRow.Folded
                        val ids = want.getJSONArray("ids")
                        assertEquals(name, (0 until ids.length()).map(ids::getString), got.values.map { it.id })
                        assertEquals(name, want.getInt("count"), got.values.size)
                    }
                    "focus" -> assertEquals(name, want.getString("id"), (got as TimelineDisplayRow.Focus).value.id)
                    else -> {
                        got as TimelineDisplayRow.Segment
                        assertEquals(name, want.getString("id"), got.value.id)
                        assertEquals(name, want.optBoolean("dim"), got.dim)
                    }
                }
            }
        }
    }

    @Test
    fun missingFieldsDecodeAsAnOrdinarySegment() {
        val plain = listOf(JSONObject("""{"id":"a","title":"t","t_start":"2026-11-05T10:00:00+08:00"}""")).items().single()
        assertFalse(plain.quiet)
        assertFalse(plain.focus)
        val marked = listOf(JSONObject("""{"id":"a","title":"t","t_start":"2026-11-05T10:00:00+08:00","quiet":true}""")).items().single()
        assertTrue(marked.quiet)
        val other = listOf(JSONObject("""{"id":"a","title":"t","t_start":"2026-11-05T10:00:00+08:00","kind":"other"}""")).items().single()
        assertFalse(other.focus)
    }

    @Test
    fun reversingTheResultKeepsTheFoldsForANewestFirstList() {
        val items = fixture.getJSONArray("cases").getJSONObject(0).getJSONArray("segments").objects().items()
        val newestFirst = foldTimeline(items.reversed(), { it.start }, { it.quiet }, { it.focus }).reversed()
        assertEquals(listOf("s6", "s5", "f1", "s4"), newestFirst.dropLast(1).map {
            when (it) {
                is TimelineDisplayRow.Segment -> it.value.id
                is TimelineDisplayRow.Focus -> it.value.id
                is TimelineDisplayRow.Folded -> "fold"
            }
        })
        assertEquals(listOf("s1", "s2", "s3"), (newestFirst.last() as TimelineDisplayRow.Folded).values.map { it.id })
    }
}
