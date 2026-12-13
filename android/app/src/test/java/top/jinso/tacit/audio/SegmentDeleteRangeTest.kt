package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File

/** H tests replay/conflicts/quota and S delivery. PCM and recovery use Android instrumentation. */
class SegmentDeleteRangeTest {
    private val fixture = JSONObject(File("../../schema/fixtures/segment-delete.json").readText())
    private fun JSONArray.span() = SegmentSpan(getLong(0), if (isNull(1)) null else getLong(1))
    private fun JSONArray.strings() = (0 until length()).map { getString(it) }.toSet()

    @Test fun A01_scene() {
        val scene = fixture.getJSONObject("scene")
        val selection = scene.getJSONObject("selection")
        val linked = selection.getJSONArray("linkedRoots").strings()
        val expected = scene.getJSONObject("expected")
        val rows = scene.getJSONArray("lines").objects()
        for (order in listOf(rows, rows.reversed())) {
            val lines = order.map { SegmentLine(it.getString("root"), it.getInt("line"), it.getJSONArray("span").span()) }
            val cut = expandSegmentDelete(selection.getJSONArray("span").span(), lines, linked)
            assertEquals(expected.getJSONArray("cut").span(), cut)
            val removed = order.filter { it.getString("root") in linked && it.getJSONArray("span").span().intersects(cut) }
            assertEquals(expected.getJSONArray("removedLines").strings(), removed.map { it.getString("id") }.toSet())
            assertEquals(expected.getJSONArray("unmodified").strings(), lines.map { it.root }.toSet() - linked)
        }
    }

    @Test fun A01_boundaries() {
        for (case in fixture.getJSONArray("boundaries").objects()) {
            val spans = case.getJSONArray("lines")
            val lines = (0 until spans.length()).map { SegmentLine("root", it, spans.getJSONArray(it).span()) }
            for (order in listOf(lines, lines.reversed())) {
                fun expand() = expandSegmentDelete(case.getJSONArray("selection").span(), order, setOf("root"),
                    case.optJSONArray("root")?.span())
                if (case.has("error")) assertEquals(case.get("error").toString(),
                    assertThrows(SegmentDeleteInvalid::class.java) { expand() }.reason)
                else assertEquals(case.getJSONArray("expected").span(), expand())
            }
        }
    }

    @Test fun A01_mapping() {
        for (case in fixture.getJSONObject("audio").getJSONArray("mapping").objects()) {
            val anchors = case.getJSONArray("anchors")
            val track = SegmentTrack((0 until anchors.length()).map { i ->
                anchors.getJSONArray(i).let { SegmentAnchor(it.getLong(0), it.getLong(1)) }
            })
            val expected = case.getJSONArray("frames")
            assertEquals(expected.getLong(0) until expected.getLong(1), track.samples(case.getJSONArray("span").span()))
        }
        val anchors = listOf(SegmentAnchor(0, 0), SegmentAnchor(100, 10), SegmentAnchor(200, 40))
        val track = SegmentTrack(anchors)
        assertEquals(9L until 12L, track.samples(SegmentSpan(91, 104)))
        val uncertain = SegmentTrack(anchors, anchors.map { it.copy(frame = it.frame + 1) })
        assertThrows(SegmentDeleteInvalid::class.java) { uncertain.samples(SegmentSpan(90, 100)) }
        assertThrows(SegmentDeleteInvalid::class.java) { track.samples(SegmentSpan(1, 201)) }
        assertThrows(SegmentDeleteInvalid::class.java) {
            expandSegmentDelete(SegmentSpan(21, 22), listOf(SegmentLine("r", 0, SegmentSpan(20, 31), uncertain)), setOf("r"))
        }
        val lines = listOf(SegmentLine("r", 0, SegmentSpan(20, 31), track), SegmentLine("r", 1, SegmentSpan(32, 40), track))
        assertEquals(SegmentSpan(20, 40), expandSegmentDelete(SegmentSpan(21, 22), lines, setOf("r")))
        val huge = SegmentTrack(listOf(SegmentAnchor(Long.MIN_VALUE, 0), SegmentAnchor(Long.MAX_VALUE, 4000000000)))
        assertEquals(2000000000L until 2000000001L, huge.samples(SegmentSpan(0, 10)))
    }
}
