package top.jinso.tacit.summary

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.ui.ConversationTranscript
import top.jinso.tacit.ui.readableConversation
import top.jinso.tacit.ui.spellConversationParagraph
import java.io.File

class NameSpellingsTest {
    private val sample = JSONObject(File("../../schema/fixtures/conversation-name-spelling.json").readText())
    private val readings = MandarinReadings(File("../../hub/src/data/mandarin-readings.tsv").readLines())

    @Test fun sharedNameSpellingChecks() {
        val checks = sample.getJSONArray("checks")
        for (i in 0 until checks.length()) {
            val row = checks.getJSONObject(i)
            val label = row.getString("name")
            val bodies = row.getJSONArray("rows")
            val revision = if (row.optBoolean("edited")) "edited" else "kite"
            val lines = (0 until bodies.length()).associate { index ->
                index + 1 to SpellingLine(ConversationPointSource("kite", revision, index), bodies.getString(index))
            }
            val rawTerms = row.getJSONArray("terms")
            val terms = List(rawTerms.length(), rawTerms::getString)
            val parsed = parseSummary(JSONObject().put("title", "纸鸢档案").put("summary", "先核对档案。")
                .put("points", JSONArray()).put("name_spellings", row.get("proposals")).toString(),
                allowed = lines.keys, spellings = terms.isNotEmpty())
            assertNull(label, parsed.second)
            val result = resolveNameSpellings(requireNotNull(parsed.first).nameSpellings, terms, lines,
                eligible = !row.optBoolean("private") && !row.optBoolean("excluded")) { readings }
            assertEquals(label, row.getInt("expected_ranges"), result.size)
            if (row.optBoolean("recheck_cached")) {
                val proposal = parsed.first!!.nameSpellings.first()
                val line = lines.getValue(1)
                val start = line.text.indexOf(proposal.original)
                val cached = NameSpelling(line.source, start, start + proposal.original.length, proposal.term)
                assertEquals(label, line.text to emptyList<ReadingSpelling>(), spellReadableLine(line.text, listOf(cached)))
            }
            if (row.optBoolean("stale")) {
                val record = record(bodies.getString(0))
                val updated = record.copy(id = "edited")
                val paragraph = readableConversation(listOf(ConversationTranscript(record, updated)), emptyMap()).first()
                assertEquals(label, paragraph.line.text to emptyList<ReadingSpelling>(),
                    spellConversationParagraph(paragraph, result.groupBy { it.source }))
            }
        }
    }

    @Test fun sharedSummaryWording() {
        val cases = sample.getJSONArray("summary_text")
        for (i in 0 until cases.length()) {
            val row = cases.getJSONObject(i)
            val raw = row.getJSONObject("pairs")
            val pairs = raw.keys().asSequence().associateWith(raw::getString)
            assertEquals(row.getString("name"), row.getString("expected"), spellSummaryText(row.getString("text"), pairs))
        }
        val first = sample.getJSONArray("checks").getJSONObject(0)
        val bodies = first.getJSONArray("rows")
        val lines = (0 until bodies.length()).associate { index ->
            index + 1 to SpellingLine(ConversationPointSource("kite", "kite", index), bodies.getString(index))
        }
        val proposal = first.getJSONArray("proposals").getJSONObject(0)
        val accepted = resolveNameSpellings(listOf(NameSpellingProposal(proposal.getInt("line"), proposal.getString("original"),
            proposal.getString("term"))), listOf(proposal.getString("term")), lines) { readings }
        assertEquals(mapOf(proposal.getString("original") to proposal.getString("term")), acceptedSpellingPairs(accepted, lines))
    }

    @Test fun sharedDisplayWithUtf16Coordinates() {
        val display = sample.getJSONObject("display")
        val wire = display.getJSONObject("wire")
        val turn = wire.getJSONArray("turns").getJSONObject(0)
        val original = display.getString("original_text")
        val record = record(original)
        val paragraph = readableConversation(listOf(ConversationTranscript(record, record)), emptyMap()).single()
        val saved = display.getJSONArray("stored")
        val spellings = decodeNameSpellings(saved)
        val (text, marks) = spellConversationParagraph(paragraph, spellings.groupBy { it.source })
        assertEquals(original, paragraph.line.text)
        assertEquals(turn.getString("text"), text)
        val expected = turn.getJSONArray("spellings")
        assertEquals(List(expected.length()) {
            val entry = expected.getJSONObject(it)
            ReadingSpelling(entry.getInt("start"), entry.getInt("end"), entry.getString("original"))
        }, marks)
        assertEquals(spellings, decodeNameSpellings(spellings.toSpellingJson()))
    }

    @Test fun summaryRequestOnlyAddsSpellingWhenTermsExist() {
        val root = record("先核对纸园档案。")
        val chunks = summaryChunks(summaryTurns(root, null, root.body))
        val prompts = mutableListOf<JSONArray>()
        val client = SummaryClient(SummaryModel("http://127.0.0.1/v1", "fixture", "")) { _, _, body ->
            prompts += JSONObject(body).getJSONArray("messages")
            val summary = """{"title":"纸鸢档案","summary":"先核对档案。","points":[],"name_spellings":[{"line":1,"original":"纸园档案","term":"纸鸢档案"}]}"""
            200 to JSONObject().put("choices", JSONArray().put(JSONObject().put("finish_reason", "stop")
                .put("message", JSONObject().put("content", summary)))).toString()
        }
        assertTrue(client.summarize(0, 1000, chunks).nameSpellings.isEmpty())
        assertFalse(prompts.single().toString().contains("name_spellings"))
        prompts.clear()
        val result = client.summarize(0, 1000, chunks, terms = listOf("纸鸢档案"))
        assertTrue(prompts.single().toString().contains("name_spellings"))
        assertEquals(1, result.nameSpellings.size)
    }

    private fun record(text: String) = HistoryRecord("kite", "android.audio", "纸园档案",
        "[10:00:03] 我：$text", 1000, 2000, null, "normal", null, 0)
}
