package top.jinso.tacit.data

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.time.Instant
import java.time.ZoneId

class DiagnosticShareTest {
    private val fixture = JSONObject(File("../../schema/fixtures/diagnostic-share.json").readText())

    @Test fun sharesExactlyThePreviewAndExcludesItsOwnButtonsAndUnregisteredText() {
        val sample = fixture.getJSONObject("android_sample")
        val end = Instant.parse(sample.getString("to")).toEpochMilli()
        val buttons = sample.getJSONArray("buttons")
        val events = List(buttons.length()) { index ->
            RecentOperation(end - index, DiagnosticButton.entries.single { it.wire == buttons.getString(index) })
        } + RecentOperation(end - DIAGNOSTIC_REPORT_WINDOW_MS - 60_000, DiagnosticButton.UPDATE_CHECK)
        val snapshot = RecentOperationsSnapshot(end, events, end)
        // The report covers the 15 minutes before the failure, like the Mac, not the whole local week.
        assertEquals(Instant.parse(sample.getString("from")).toEpochMilli(), end - DIAGNOSTIC_REPORT_WINDOW_MS)
        val version = sample.getJSONArray("system").let { parts -> List(parts.length(), parts::getInt).joinToString(".") }
        val report = DiagnosticShare.make(DiagnosticCategory.ORIGINALS, sample.getString("app_version"),
            "$version-fixture-only-vendor", snapshot, DiagnosticRecovery.UNRESOLVED, sample.getBoolean("chinese"),
            zone = ZoneId.of(sample.getString("time_zone")))
        assertEquals(sample.getString("title"), report.title)
        assertEquals(sample.getString("body"), report.body)
        assertEquals(sample.getString("url"), report.url())
        assertEquals(sample.getString("title") + "\n\n" + sample.getString("body"), report.text)

        val forbidden = fixture.getJSONObject("sample").getJSONObject("disallowed")
        for (key in forbidden.keys()) assertFalse(report.text.contains(forbidden.getString(key)))
        assertFalse(report.text.contains("fixture-only-vendor"))
        assertFalse(DiagnosticShare.make(DiagnosticCategory.SYNC, "fixture-version", "fixture-os", snapshot,
            DiagnosticRecovery.UNKNOWN, false).text.contains("fixture-"))
    }

    @Test fun usesTheSharedEscapingAndEncodedByteBoundaries() {
        assertEquals(fixture.getString("base_url"), DIAGNOSTIC_ISSUE_BASE)
        assertEquals(fixture.getInt("url_limit"), DIAGNOSTIC_ISSUE_LIMIT)
        val encoding = fixture.getJSONObject("encoding")
        val essential = encoding.getJSONArray("essential").let { List(it.length(), it::getString) }
        val exact = DiagnosticShare.fit(encoding.getString("title"), essential, emptyList(), encoding.getString("heading"), emptyList())
        assertEquals(encoding.getString("body"), exact.body)
        assertEquals(encoding.getString("url"), exact.url())

        val cases = fixture.getJSONArray("length_cases")
        val heading = encoding.getString("heading")
        for (index in 0 until cases.length()) {
            val sample = cases.getJSONObject(index)
            val label = sample.getString("name")
            val keyPoints = listOf(sample.getJSONObject("essential").repeatedText())
            val details = listOf(sample.getJSONObject("detail").repeatedText()).filter(String::isNotEmpty)
            val steps = sample.getJSONArray("steps").let { list ->
                List(list.length()) { list.getJSONObject(it).repeatedText() }
            }
            val report = DiagnosticShare.fit(sample.getString("title"), keyPoints, details, heading, steps)
            val visibleSteps = steps.take(sample.getInt("shown_steps"))
            val expected = keyPoints + details.takeIf { sample.getBoolean("keeps_detail") }.orEmpty() +
                if (visibleSteps.isEmpty()) emptyList() else listOf("", heading) + visibleSteps
            assertEquals(label, expected.joinToString("\n"), report.body)
            assertEquals(label, if (sample.isNull("url_bytes")) null else sample.getInt("url_bytes"),
                report.url()?.toByteArray(Charsets.UTF_8)?.size)
        }
    }

    private fun JSONObject.repeatedText() = getString("text").repeat(getInt("count"))
    private fun DiagnosticShare.url() = encodedQuery?.let { "$DIAGNOSTIC_ISSUE_BASE?$it" }
}
