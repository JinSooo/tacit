package top.jinso.tacit.ask

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.i18n.AppLang
import java.io.File
import java.time.Instant

class AskContractTest {
    @Test fun sharedAnswersDropUnverifiedCitations() {
        val fixtures = JSONArray(File("../../schema/fixtures/ask-answers.json").readText())
        for (index in 0 until fixtures.length()) {
            val fixture = fixtures.getJSONObject(index)
            val evidence = fixture.getJSONArray("evidence")
            val items = evidence.askObjects().map { row ->
                val n = row.getInt("n")
                AskEvidence(n, row.optString("root", "fixture-$n"), "fixture-$n", "android.audio",
                    Instant.parse(row.optString("at", "2026-12-10T16:00:00+08:00")), "Fixture", row.getString("quote"))
            }
            val result = checkAskAnswer(fixture.getJSONObject("output").getJSONArray("sentences"), items,
                listOf(AskQuery("灯塔", null, null, null)), fixture.optString("question"), AppLang.fromHub(fixture.optString("language")) ?: AppLang.ZH,
                fixture.optBoolean("partial"))
            val expected = fixture.getJSONObject("expected")
            assertEquals(fixture.getString("name"), expected.getString("status"), result.status)
            assertEquals(expected.getJSONArray("sentences").toString(), result.sentencesJson().toString())
            assertEquals(expected.getJSONArray("evidence").toString(), JSONArray(result.cited).toString())
        }
    }
}
