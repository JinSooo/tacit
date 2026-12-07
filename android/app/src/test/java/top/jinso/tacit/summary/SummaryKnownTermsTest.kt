package top.jinso.tacit.summary

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.i18n.AppLang
import java.io.File

class SummaryKnownTermsTest {
    private val fixture = JSONObject(File("../../schema/fixtures/conversation-summary-known-terms.json").readText())

    @Test fun sharedFixtureMatchesTheVocabularyOutsideTheDataBlock() {
        val cases = fixture.getJSONArray("cases")
        for (i in 0 until cases.length()) {
            val sample = cases.getJSONObject(i)
            val lang = if (sample.getString("lang") == "zh") AppLang.ZH else AppLang.EN
            val terms = requireNotNull(decodeSummaryKnownTerms(sample.getJSONArray("terms")))
            val baseline = SummaryPrompt.user(0, 60_000, "Synthetic speech.", 2, lang)
            val expected = baseline.replace("\n<data>", sample.getString("section") + "\n<data>")
            assertEquals(expected, SummaryPrompt.user(0, 60_000, "Synthetic speech.", 2, lang, terms))
            assertEquals(if (terms.isEmpty()) "" else fixture.getString("hash"), summaryKnownTermsHash(terms))
        }
    }

    @Test fun eachChunkAndTheMergeGetTheSameVocabulary() {
        val sample = fixture.getJSONArray("cases").getJSONObject(1)
        val terms = requireNotNull(decodeSummaryKnownTerms(sample.getJSONArray("terms")))
        val section = sample.getString("section")
        val requests = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.test/v1", "fixture", ""), AppLang.EN) { _, _, body ->
            requests += JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            val output = JSONObject.quote("""{"title":"Stock check","summary":"The stock check was scheduled.","points":[]}""")
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":$output}}]}"""
        }
        val input = SummaryChunks(listOf(
            SummaryChunk(1, "Synthetic speech A.", emptyMap()),
            SummaryChunk(2, "Synthetic speech B.", emptyMap()),
        ), total = 2, omitted = false, pointLimit = 2)
        client.summarize(0, 60_000, input, terms = terms)
        assertEquals(3, requests.size)
        assertTrue(requests[0].startsWith("This is part 1/2"))
        assertTrue(requests[1].startsWith("This is part 2/2"))
        assertTrue(requests[2].startsWith("The <data> contains candidate summaries"))
        for (request in requests) {
            assertTrue(request.contains(section + "\n<data>\n"))
            assertTrue(terms.none { it in request.substringAfter("\n<data>\n") })
        }
    }

    @Test fun providerFailureCannotEchoAVocabularyEntryIntoLogs() {
        val reply = JSONObject("""{"error":{"type":"Cobalt Shelf","code":"Cobalt Shelf","message":"Cobalt Shelf"}}""")
        assertEquals("HTTP 422", summaryFailureLog(422, reply, hasTerms = true))
    }

    @Test fun localTermsRequireEligibleEvidenceAndRejectNamesThatFailTheLimits() {
        val now = 40 * 86_400_000L
        val evidence = linkedMapOf("Valen" to setOf("recent"), "Older Vale" to setOf("older"),
            "Valen Private" to setOf("private"), "Valen Deleted" to setOf("deleted"), "Valen Excluded" to setOf("excluded"),
            "A Future Name" to setOf("future"))
        for (name in listOf("我", "对方 1", "Speaker 12", "Repository", "42", "燐", "Too Many Words For A Name", "L".repeat(33))) {
            evidence[name] = setOf("recent")
        }
        val times = mapOf("recent" to now, "older" to 0L, "future" to now + 1)
        assertEquals(listOf("Valen", "Older Vale"), localSummaryKnownTerms(evidence, times, now))
        val manyNames = List(50) { "Vale" + it.toString().padStart(2, '0') }
        assertEquals(manyNames.take(40), localSummaryKnownTerms(manyNames.associateWith { setOf("recent") }, times, now))
        val longNames = manyNames.map { it.padEnd(25, 'a') }
        assertEquals(longNames.take(16), localSummaryKnownTerms(longNames.associateWith { setOf("recent") }, times, now))
        assertNull(decodeSummaryKnownTerms(JSONArray(listOf("Vale\nForge"))))
        assertNull(decodeSummaryKnownTerms(JSONArray(longNames.take(17))))
    }
}
