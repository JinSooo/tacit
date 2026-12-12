package top.jinso.tacit.ui

import java.io.File
import java.time.LocalDate
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class WeekReviewTest {
    private fun JSONArray.values() = (0 until length()).map { getString(it) }

    @Test fun weekDatesAndExistingOverviews() {
        val cases = JSONObject(File("../../schema/fixtures/week-review.json").readText())
        val dates = cases.getJSONArray("dates")
        repeat(dates.length()) { i ->
            val row = dates.getJSONObject(i)
            val actual = weekDates(LocalDate.parse(row.getString("selected")), LocalDate.parse(row.getString("today")))
            assertEquals(row.getJSONArray("expected").values(), actual.map { it.toString() })
        }
        val content = cases.getJSONArray("content")
        repeat(content.length()) { i ->
            val row = content.getJSONObject(i)
            assertEquals(row.getString("expected"), weekLine(row.getString("summary"), row.getJSONArray("titles").values()))
        }
    }
}
