package top.jinso.tacit.ask

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class AskContractTest {
    @Test fun sharedAnswersDropUnverifiedCitations() {
        val fixtures = JSONArray(File("../../schema/fixtures/ask-answers.json").readText())
        for (index in 0 until fixtures.length()) {
            val fixture = fixtures.getJSONObject(index)
            val evidence = fixture.getJSONArray("evidence")
            val numbers = (0 until evidence.length()).map { evidence.getJSONObject(it).getInt("n") }
            val result = checkAskAnswer(fixture.getJSONObject("output").getJSONArray("sentences"), numbers)
            val expected = fixture.getJSONObject("expected")
            assertEquals(fixture.getString("name"), expected.getString("status"), result.status)
            assertEquals(expected.getJSONArray("sentences").toString(), result.sentencesJson().toString())
            assertEquals(expected.getJSONArray("evidence").toString(), JSONArray(result.cited).toString())
        }
    }
}
