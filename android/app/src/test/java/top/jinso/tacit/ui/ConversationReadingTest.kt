package top.jinso.tacit.ui

import androidx.compose.ui.graphics.Color
import androidx.lifecycle.SavedStateHandle
import androidx.compose.ui.text.SpanStyle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings

class ConversationReadingTest {
    @Test fun processRestartResolvesTheCurrentLocalConversationOnlyOnce() {
        val saved = SavedStateHandle()
        val record = HistoryRecord("clip", "android.audio", "对话", "旧句子", 0, 4000, null, "normal", null, 0)
        ReadingModel(saved).conversation = listOf(record)
        val current = record.copy(body = "新句子")
        val rows = listOf(AudioConversationRow("example", 0, listOf(current), false))
        val restored = ReadingModel(saved)
        restored.restoreConversation(rows, emptySet())
        assertEquals(listOf(current), restored.conversation)
        restored.conversation = emptyList()
        val closed = ReadingModel(saved)
        closed.restoreConversation(rows, emptySet())
        assertTrue(closed.conversation.isEmpty())
        for (missing in listOf(true, false)) {
            ReadingModel(saved).conversation = listOf(record)
            val restarted = ReadingModel(saved)
            if (missing) restarted.restoreConversation(emptyList(), emptySet())
            else restarted.restoreConversation(rows, setOf(record.id))
            restarted.restoreConversation(rows, emptySet())
            assertTrue(restarted.conversation.isEmpty())
        }
    }

    @Test fun unsavedWordsSurviveRecreatingTheViewButNeverFollowTheReaderToAnotherRecording() {
        val model = ReadingModel()
        val record = HistoryRecord("clip", "android.audio", "对话", "六点见", 0, 4_000, null, "normal", null, 0)
        model.conversation = listOf(record)
        val edit = ConversationLineDraft(record.id, TranscriptLineCorrection("v1", 0, record.body), "七点见")
        model.transcriptEdits.line.value = edit
        model.conversation = listOf(record.copy(title = "见面时间"))
        assertEquals(edit, model.transcriptEdits.line.value)
        model.conversation = emptyList()
        model.conversation = listOf(record)
        assertFalse(model.transcriptEdits.active)
        model.transcriptEdits.line.value = edit
        model.conversation = listOf(record.copy(id = "another"))
        assertFalse(model.transcriptEdits.active)
    }

    @Test fun relisteningChangesReadableParagraphsAndKeepsOriginalCoordinates() {
        val body = "[10:00:01] 我：先把纸灯挂在门口。\n[10:00:03] 对方 1：あお\n[10:00:04] 我：LED"
        val original = HistoryRecord("clip", "android.audio", "对话记录", body, 0, 4_000, null, "normal", null, 0)
        val detail = TranscriptDetail(body, relisten = mapOf(1 to "挂在窗边吧。", 2 to null))
        val source = ConversationTranscript(original, original)
        val paragraphs = readableConversation(listOf(source), mapOf(original.id to detail))
        assertEquals(listOf("先把纸灯挂在门口。", "挂在窗边吧。"), paragraphs.map { it.line.text })
        assertEquals(source.source(1), paragraphs.last().sentences.single().source)
        assertEquals("[10:00:03] 对方 1：あお", source.lines[1])

        val correction = original.copy(id = "edit", body = body.replace("あお", "靠门挂。"), corrects = original.id)
        val corrected = readableConversation(listOf(ConversationTranscript(original, correction)), mapOf(original.id to detail))
        assertTrue(corrected.any { it.line.text == "靠门挂。" })
        assertFalse(corrected.any { it.line.text == "挂在窗边吧。" })
    }

    @Test fun everySentenceKeepsItsWrittenClockWhenTheAudioIndexHasNone() {
        val body = "[10:00:01] 我：先把纸灯挂在门口。\n[10:00:03] 对方 1：挂在窗边吧。"
        val record = HistoryRecord("clip", "android.audio", "对话记录", body, 0, 4_000, null, "normal", null, 0)
        val rendered = TranscriptDetail("我：先把纸灯挂在门口。\n对方 1：挂在窗边吧。")
        val paragraphs = readableConversation(listOf(ConversationTranscript(record, record)), mapOf(record.id to rendered))
        assertEquals(listOf("10:00:01", "10:00:03"), paragraphs.map { it.sentences.single().clock })
    }

    @Test fun aCorrectedTranscriptReadsThroughTheSamePathAsTheOriginal() {
        // A line correction keeps "[clock] speaker：" on each line; shown as-is it became one paragraph of raw lines.
        val original = "[10:00:01] 我：先把纸灯挂在门口。\n[10:00:03] 对方 1：门口风大，挂在窗边吧。"
        val corrected = original.replace("挂在窗边吧", "挂在窗边的钩子上吧")
        val displayed = recordReadingText(original, corrected, rendered = null, audio = true, localize = null)

        assertEquals(
            listOf(TranscriptLine("我", "先把纸灯挂在门口。"), TranscriptLine("对方 1", "门口风大，挂在窗边的钩子上吧。")),
            readableTranscriptTurns(displayed).map { it.line },
        )
        assertEquals("localized:改过的", recordReadingText("原来的", "改过的", null, audio = false, localize = { "localized:$it" }))
        assertEquals("改过的", recordReadingText("原来的", "改过的", null, audio = false, localize = null))
    }

    @Test fun originalSourceHighlightsTheEntireLocalizedLine() {
        val strings = TestStrings(AppLang.EN)
        val style = SpanStyle(background = Color.Yellow)
        val samples = listOf(
            "[10:00:00] 我：嗯" to "[10:00:00] Me：嗯",
            "[10:00:01] 对方 1：好" to "[10:00:01] Speaker 1：好",
        )
        for ((raw, expected) in samples) {
            val rendered = originalSourceText(raw, AppLang.EN, strings, style, UiFormat(strings, AppLang.EN, true))
            assertEquals(expected, rendered.text)
            val span = rendered.spanStyles.single()
            assertEquals(0, span.start)
            assertEquals(expected.length, span.end)
            assertEquals(style, span.item)
        }
    }

    @Test fun onlyPointsWithAvailableSourcesUseClickingInsteadOfTextSelection() {
        val source = ConversationPointSource("clip", "clip", 0)
        val sources = listOf(emptyList(), listOf(source))
        assertTrue(conversationPointIsSelectable(sources[0]))
        assertFalse(conversationPointIsSelectable(sources[1]))
        assertTrue(conversationPointIsSelectable(emptyList<List<ConversationPointSource>>().getOrNull(0).orEmpty()))
    }
}
