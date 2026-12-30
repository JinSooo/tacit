package top.jinso.tacit.ask

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.ui.AskQuote
import java.io.File
import java.time.Instant

class AskContractTest {
    @Test fun aQuietPhoneReplyIsNotAttributedToAnyone() {
        val reply = JSONObject(File("../../schema/fixtures/android-quiet-reply.json").readText())
        assertEquals(listOf(AskQuote.Turn(reply.getString("speaker"), reply.getString("words"))),
            AskQuote.turns(reply.getString("line"), reply.getString("source")))
    }

    @Test fun sharedAnswersDropUnverifiedCitations() {
        val fixtures = JSONArray(File("../../schema/fixtures/ask-answers.json").readText())
        for (index in 0 until fixtures.length()) {
            val fixture = fixtures.getJSONObject(index)
            val evidence = fixture.getJSONArray("evidence")
            val items = evidence.askObjects().map { row ->
                val n = row.getInt("n")
                AskEvidence(n, row.optString("root", "fixture-$n"), row.optString("version", "fixture-$n"), "android.audio",
                    Instant.parse(row.optString("at", "2026-12-10T16:00:00+08:00")), "Fixture", row.getString("quote"))
            }
            val words = fixture.optJSONArray("keywords") ?: JSONArray().put("灯塔")
            val queries = (0 until words.length()).map { AskQuery(words.getString(it), null, null, null) }
            val result = checkAskAnswer(fixture.getJSONObject("output").getJSONArray("sentences"), items,
                queries, fixture.optString("question"), AppLang.fromHub(fixture.optString("language")) ?: AppLang.ZH,
                fixture.optBoolean("partial"))
            val expected = fixture.getJSONObject("expected")
            assertEquals(fixture.getString("name"), expected.getString("status"), result.status)
            assertEquals(fixture.getString("name"), expected.getJSONArray("sentences").toString(), result.sentencesJson().toString())
            assertEquals(fixture.getString("name"), expected.getJSONArray("evidence").toString(), JSONArray(result.cited).toString())
        }
    }

    // A quoted answer showed the stored text as it is, speaker marks and clock times included (found on 2026-12-17).
    @Test fun quotedAnswersSayWhoSpokeInsteadOfStorageMarks() {
        val fixtures = JSONArray(File("../../schema/fixtures/ask-quote-lines.json").readText())
        for (index in 0 until fixtures.length()) {
            val fixture = fixtures.getJSONObject(index)
            val name = fixture.getString("name")
            val quote = fixture.getString("quote")
            val lead = if (fixture.isNull("lead")) null else fixture.getString("lead")
            assertEquals(name, lead, AskQuote.lead(fixture.getString("text"), quote))
            val turns = fixture.getJSONArray("turns")
            assertEquals(name, (0 until turns.length()).map(turns::getJSONArray).map { row ->
                AskQuote.Turn(if (row.isNull(0)) null else row.getString(0), row.getString(1))
            }, AskQuote.turns(quote, fixture.getString("source")))
        }
    }
}
