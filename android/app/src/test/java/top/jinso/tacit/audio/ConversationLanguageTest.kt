package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class ConversationLanguageTest {
    @Test fun conversationLanguageMatchesSharedFixtures() {
        val fixture = JSONObject(File("../../schema/fixtures/conversation-language.json").readText())
        val thresholds = fixture.getJSONObject("thresholds")
        with(ConversationLanguage.Thresholds) {
            assertEquals(
                mapOf(
                    "minMainSpeechMs" to minMainSpeechMs,
                    "minMainSharePercent" to minMainSharePercent,
                    "maxUnknownSharePercent" to maxUnknownSharePercent,
                    "maxMinoritySharePercent" to maxMinoritySharePercent,
                    "maxShortSegmentMs" to maxShortSegmentMs,
                    "maxConnectedGapMs" to maxConnectedGapMs,
                ),
                thresholds.keys().asSequence().associateWith(thresholds::getLong),
            )
        }
        val cases = fixture.getJSONArray("cases")
        // relisten_outcome belongs to the second pass. Phone relistening awaits real-device memory and accelerator measurements.
        for (index in 0 until cases.length()) {
            val example = cases.getJSONObject(index)
            val lines = example.getJSONArray("segments")
            val segments = List(lines.length()) { line ->
                val segment = lines.getJSONObject(line)
                ConversationLanguage.Segment(
                    segment.getString("id"),
                    segment.nullableString("language"),
                    segment.getLong("durationMs"),
                    segment.nullableString("speaker"),
                    segment.getLong("startMs"),
                )
            }
            val expected = example.getJSONObject("expected")
            assertEquals(
                example.getString("name"),
                ConversationLanguage.Plan(
                    expected.nullableString("mainLanguage"),
                    expected.getJSONArray("retrySegmentIds").strings(),
                    expected.getJSONArray("keepSegmentIds").strings(),
                ),
                ConversationLanguage.plan(segments),
            )
        }
    }

    private fun JSONObject.nullableString(key: String): String? =
        if (isNull(key)) null else getString(key)

    private fun JSONArray.strings(): List<String> = List(length(), ::getString)
}
