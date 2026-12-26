package top.jinso.tacit.sync

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.learnSummaryPointLimit
import top.jinso.tacit.data.resetSummaryPointLimitWhenPairingChanges

internal fun summaryUploadBody(connection: JSONObject, summarizing: Boolean, summaries: List<ConversationSummary>): JSONObject {
    val upload = SummaryUpload(connection, summarizing, MAX_ENVELOPE)
    for (summary in summaries) check(upload.add(summary))
    return upload.body
}

class SummaryUploadTest {
    private val summary = ConversationSummary("record", listOf("record"), 0L, 1L, "展柜盘点", "盘点日期已经确定。",
        List(7) { "合成要点 ${it + 1}" }, List(7) { listOf(ConversationPointSource("record", "record", it)) })

    private fun paired() = JSONObject().put("hub", "synthetic-hub").put("device", "synthetic-phone")

    private fun assertUpload(connection: JSONObject, limit: Int) {
        val body = summaryUploadBody(connection, true, listOf(summary))
        val sent = body.getJSONArray("summaries").getJSONObject(0)
        val points = sent.getJSONArray("points")
        val sources = sent.getJSONArray("point_sources")
        assertEquals(summary.points.take(limit), points.strings())
        assertEquals(limit, sources.length())
        assertEquals((0 until limit).toList(), List(sources.length()) {
            sources.getJSONArray(it).getJSONObject(0).getInt("line_index")
        })
        assertEquals(7, summary.points.size)
        assertEquals(7, summary.pointSources?.size)
    }

    @Test fun unknownHubGetsFivePointsWithTheirSources() {
        val connection = paired()
        assertFalse(connection.learnSummaryPointLimit(JSONObject()))
        assertUpload(connection, 5)
    }

    @Test fun storedAnnouncementAllowsSevenPoints() {
        val connection = paired()
        assertTrue(connection.learnSummaryPointLimit(JSONObject("""{"summary_max_points":7}""")))
        assertUpload(JSONObject(connection.toString()), 7)
        assertTrue(connection.learnSummaryPointLimit(JSONObject("""{"summary_max_points":10}""")))
        assertUpload(connection, 7)
    }

    @Test fun changingOrRemovingThePairingClearsTheAnnouncement() {
        val previous = paired()
        previous.learnSummaryPointLimit(JSONObject("""{"summary_max_points":7}"""))
        val same = JSONObject(previous.toString()).put("manual", "http://example.test")
        assertFalse(same.resetSummaryPointLimitWhenPairingChanges(previous))
        assertUpload(same, 7)

        val repaired = JSONObject(previous.toString()).put("device", "synthetic-phone-after-repair")
        assertTrue(repaired.resetSummaryPointLimitWhenPairingChanges(previous))
        assertUpload(repaired, 5)

        val removed = JSONObject(previous.toString()).put("removed", true)
        assertTrue(removed.resetSummaryPointLimitWhenPairingChanges(previous))
        assertFalse(removed.has("summary_max_points"))
        assertTrue(null.resetSummaryPointLimitWhenPairingChanges(previous))
    }
}
