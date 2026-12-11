package top.jinso.tacit.core

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class ConversationLineCorrectionTest {
    @Test fun sharedLineCorrectionCases() {
        val samples = JSONArray(File("../../schema/fixtures/conversation-line-correction.json").readText())
        for (index in 0 until samples.length()) {
            val sample = samples.getJSONObject(index)
            val name = sample.getString("name")
            val revision = sample.getString("revision_id")
            val edit = TranscriptLineCorrection(sample.getString("expected_revision_id"),
                sample.getInt("line_index"), sample.getString("original_text"))
            val result = runCatching { replaceTranscriptLine(revision, sample.getString("body"), edit, sample.getString("new_text")) }
            when (sample.getInt("status")) {
                200 -> assertEquals(name, sample.getString("result"), result.getOrThrow())
                400 -> assertTrue(name, result.exceptionOrNull() is IllegalArgumentException)
                409 -> {
                    val conflict = result.exceptionOrNull() as? TranscriptLineConflict ?: error(name)
                    assertEquals(name, revision, conflict.revisionId)
                    assertEquals(name, sample.optionalString("current_text"), conflict.currentText)
                }
                else -> error(name)
            }
        }
    }
}
