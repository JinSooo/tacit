package top.jinso.tacit.ui.components

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class EnsoTest {
    @Test fun brushAndRevealFollowTheSharedContour() {
        val fixture = JSONObject(File("../../schema/fixtures/enso-geometry.json").readText())
        fun JSONArray.numbers() = (0 until length()).map { getDouble(it).toFloat() }
        val rows = fixture.getJSONArray("curves")
        val expected = (0 until rows.length()).map { rows.getJSONArray(it).numbers() }
        assertEquals(expected, Enso.curves.map { row -> row.map(Int::toFloat) })
        val spine = fixture.getJSONArray("spine")
        assertEquals((0 until spine.length()).map { spine.getJSONArray(it).numbers() },
            Enso.spine.map { row -> row.map(Int::toFloat) })
        assertEquals(fixture.getInt("nib"), Enso.NIB)
        val box = Enso.viewBox
        assertEquals(fixture.getJSONArray("viewBox").numbers(), listOf(box.left, box.top, box.width, box.height))
    }
}
