package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import org.json.JSONArray
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.HistoryRecord

class ConversationShareTest {
    private fun paragraphs(body: String): List<ConversationParagraph> {
        val record = HistoryRecord("clip", "android.audio", "Practice", body, 1_000, 2_000, null, "normal", null, 0)
        return readableConversation(listOf(ConversationTranscript(record, record)), emptyMap())
    }

    @Test fun `share follows the reading order and uses localized speaker names`() {
        val paragraphs = paragraphs(
            "[09:00:01] 我：Um\n[09:00:02] 我：The paper rocket is ready.\n" +
                "[09:00:03] 我：We can test it.\n[09:00:05] 对方 1：Try it by the window.",
        )

        val text = conversationShareText(
            "Paper rocket", "Dec 6, 2026, 9:00 AM", "The rocket is ready for a test.",
            listOf("Use a paper nose", "Try by the window"), paragraphs,
        ) { if (it == "我") "Me" else "Speaker 1" }

        assertEquals(
            "Paper rocket\n\nDec 6, 2026, 9:00 AM\n\nThe rocket is ready for a test.\n\n" +
                "• Use a paper nose\n• Try by the window\n\nMe\nThe paper rocket is ready. We can test it." +
                "\n\nSpeaker 1\nTry it by the window.",
            text,
        )
    }

    @Test fun `without a title or summary the date is followed directly by the readable words`() {
        val paragraphs = paragraphs("[09:00:02] 我：蓝纸放在窗边。\n\n准备检查。")
        assertEquals(
            "2026 年 12 月 6 日 09:00\n\n我\n蓝纸放在窗边。\n\n准备检查。",
            conversationShareText(null, "2026 年 12 月 6 日 09:00", null, emptyList(), paragraphs) { it },
        )
    }

    @Test fun minimalShareMatchesDesktopAndContainsNoHeaderOrAttribution() {
        val cases = JSONArray(File("../../schema/fixtures/conversation-share.json").readText())
        for (index in 0 until cases.length()) {
            val row = cases.getJSONObject(index)
            val turns = row.getJSONArray("turns")
            val blocks = List(turns.length()) { i ->
                val turn = turns.getJSONObject(i)
                ConversationParagraph(TranscriptLine(turn.getString("speaker"), turn.getString("text")), emptyList())
            }
            val preview = conversationPreview(if (row.isNull("summary")) null else row.getString("summary"), blocks) { it }
            assertEquals(if (row.isNull("preview")) null else row.getString("preview"), preview?.text(false))
        }
    }

    @Test fun readableShareDoesNotIncludeTheSummaryOrEmptyTurns() {
        val preview = conversationPreview("Only the brief", listOf(
            ConversationParagraph(TranscriptLine("对方 1", " "), emptyList()),
            ConversationParagraph(TranscriptLine("我", "First."), emptyList()),
            ConversationParagraph(TranscriptLine("Lark", "Second."), emptyList(), named = true),
        )) { "Me" }!!
        assertEquals("Only the brief", preview.text(false))
        assertEquals("Me\nFirst.\n\nLark\nSecond.", preview.text(true))
        assertEquals(listOf("Me", "Lark"), preview.bylines.map { preview.text(true).substring(it) })
    }
}
