package top.jinso.tacit.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.summary.summaryTurns
import java.io.File

class ConversationParticipantAliasTest {
    @Test fun sharedParticipantLabelsNamesAndProjection() {
        val data = JSONObject(File("../../schema/fixtures/conversation-participant-alias.json").readText())
        fun rows(key: String) = data.getJSONArray(key).let { items -> List(items.length(), items::getJSONObject) }
        for (item in rows("labels")) {
            assertEquals(item.getString("line"), item.optionalString("number"), numberedParticipant(item.getString("line")))
        }
        for (item in rows("validation")) {
            assertEquals(item.getString("input"), item.optionalString("normalized"), normalizeParticipantName(item.getString("input")))
        }
        val roots = rows("roots").associateBy { it.getString("id") }
        val primary = roots.getValue("phone-a").getJSONArray("lines")
        val raw = listOf(primary.getString(0), primary.getString(1)).joinToString("\n")
        val record = HistoryRecord("fixture-a", "android.audio", "纸鸢档案", raw, 0, 1, null, "normal", null, 0)
        val correction = record.copy(id = "fixture-revised", corrects = record.id, body = raw.replace("今天", "下午"))
        val sharedName = "乔小弦"
        val aliases = mapOf("1" to ParticipantAlias("1", sharedName, "alias-a"), "2" to ParticipantAlias("2", sharedName, "alias-b"))
        val turns = summaryTurns(record, correction, raw, aliases)
        assertEquals(listOf(sharedName, sharedName), turns.map { it.speaker })
        assertEquals(listOf(0, 1), turns.flatMap { it.lines }.map { it.source?.lineIndex })
        for (item in rows("cases")) {
            val name = item.optionalString("renamed") ?: continue
            val root = roots.getValue(item.getString("anchor"))
            val line = root.getJSONArray("lines").getString(item.getInt("line"))
            assertEquals(item.getString("summaryLine"), displayParticipantLine(line, name))
        }
    }
}
