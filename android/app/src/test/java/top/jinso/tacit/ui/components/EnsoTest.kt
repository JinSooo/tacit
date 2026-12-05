package top.jinso.tacit.ui.components

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class EnsoTest {
    @Test fun standardOutlineMatchesSharedGeometry() {
        val fixture = JSONObject(File("../../schema/fixtures/enso-geometry.json").readText())
        fun JSONArray.numbers() = (0 until length()).map(::getDouble)
        fun JSONArray.rows() = (0 until length()).map { getJSONArray(it).numbers() }

        assertEquals(fixture.getJSONArray("center").numbers(), listOf(Enso.center.x, Enso.center.y))
        assertEquals(fixture.getDouble("radius"), Enso.radius, 0.0)
        assertEquals(fixture.getDouble("startAngle"), Enso.startAngle, 0.0)
        assertEquals(fixture.getDouble("sweep"), Enso.sweep, 0.0)
        assertEquals(fixture.getDouble("tilt"), Enso.tilt, 0.0)
        assertEquals(fixture.getDouble("squash"), Enso.squash, 0.0)
        assertEquals(fixture.getJSONArray("widths").rows(), Enso.widths.map { (t, width) -> listOf(t, width) })
        assertEquals(fixture.getJSONArray("drift").rows(), Enso.drift.map { (t, offset) -> listOf(t, offset) })
        assertEquals(fixture.getJSONArray("dryStreaks").rows(), Enso.dryStreaks.map { listOf(it.at, it.from, it.to, it.width) })

        val outline = Enso.outlines().first()
        assertEquals(fixture.getInt("outlineCount"), outline.size)
        val samples = fixture.getJSONArray("outlineSamples")
        for (i in 0 until samples.length()) {
            val sample = samples.getJSONObject(i)
            val index = sample.getInt("index")
            assertEquals("x at $index", sample.getDouble("x"), outline[index].x, 0.05)
            assertEquals("y at $index", sample.getDouble("y"), outline[index].y, 0.05)
        }
    }

    @Test fun partialStrokeHasARoundedTipAndOnlyTheDryStreaksItReached() {
        assertTrue(Enso.outlines(progress = 0.0).isEmpty())
        val halfway = Enso.outlines(progress = 0.5)
        assertEquals(1, halfway.size)
        assertEquals(2 * (550 + 1) + 13, halfway.first().size)
        assertEquals(1, Enso.outlines(progress = 0.72).size)
        assertEquals(2, Enso.outlines(progress = 0.75).size)
        assertEquals(4, Enso.outlines(progress = 0.9).size)
        assertEquals(1, Enso.outlines(Enso.small, progress = 0.9).size)
    }
}
