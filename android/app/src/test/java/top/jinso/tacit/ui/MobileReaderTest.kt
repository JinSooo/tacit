package top.jinso.tacit.ui

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.data.ThemeAccent

class MobileReaderTest {
    private val theme = ReaderStyle(false, ThemeAccent.PLUM, 1f)

    @Test fun displayEventsCannotDriveNavigationOrPassThroughPrivateLabels() {
        val page = ReaderPage(inline = true)
        val rows = listOf(ReaderRow("date", "1 月 2 日"), ReaderRow("match", "北门", label = "native only"))
        val first = page.update(rows, theme)!!
        assertFalse(first.toString().contains("native only"))
        assertNull(page.update(rows, theme))
        page.onLayout = { error("Unexpected layout message") }
        for (action in listOf("open", "delete", "visible")) {
            page.receive(mapOf("event" to action, "revision" to first["revision"], "heights" to listOf(28, 42)))
        }
    }

    @Test fun invalidOrOldMeasurementsCannotMoveAnActionTarget() {
        val page = ReaderPage(inline = true)
        val rows = listOf(ReaderRow("match", "A"), ReaderRow("match", "乙"))
        val first = page.update(rows, theme)!!
        val next = page.update(rows, theme.copy(scale = 1.5f, dark = true))!!
        val layouts = mutableListOf<List<androidx.compose.ui.unit.Dp>>()
        page.onLayout = { layouts.add(it) }
        fun send(value: List<*>, revision: Any? = next["revision"]) =
            page.receive(mapOf("event" to "layout", "revision" to revision, "heights" to value))
        send(listOf(24, 27), first["revision"])
        send(listOf(48))
        send(listOf(48, Double.NaN))
        send(listOf(48, Double.POSITIVE_INFINITY))
        send(listOf(48, -1))
        send(listOf("48", 0))
        send(listOf(48, 63.5))
        assertEquals(listOf(listOf(48.dp, 63.5.dp)), layouts)
        assertEquals("plum", next["accent"])
    }

    @Test fun aRecycledReaderRejectsDelayedGeometryEvenForIdenticalText() {
        val page = ReaderPage(inline = true)
        val rows = listOf(ReaderRow("match", "同一句。"))
        val old = page.update(rows, theme)!!
        page.onLayout = { error("old owner should be detached") }
        page.detach()
        val current = page.update(rows, theme)!!
        val accepted = mutableListOf<Int>()
        page.onLayout = { accepted.add(it.single().value.toInt()) }
        for ((revision, value) in listOf(old to 42, current to 68)) {
            page.receive(mapOf("event" to "layout", "revision" to revision["revision"], "heights" to listOf(value)))
        }
        assertEquals(listOf(68), accepted)
    }

    @Test fun compactTimelineKeepsSensitiveRowsAndTheDestinationSeparate() {
        val rows = List(97) { index ->
            val scene = AudioConversationRow("sample-$index", 97000L - index * 1000L, emptyList(), private = index == 12)
            TimelineLine.Row(PhoneTimelineEntry.Local(scene), member = index == 33)
        }
        val runs = timelineReaderRuns(rows, rows[57].key)
        assertEquals(rows, runs.flatten())
        for (index in listOf(12, 33, 57)) {
            assertEquals(listOf(rows[index]), runs.single { rows[index] in it })
        }
        assertTrue(runs.first().size > READER_WINDOW)
    }

    @Test fun longTranscriptKeepsAllParagraphsAndItsJumpTarget() {
        val text = List(1801) { i -> if (i == 1618) "🧭临时证\n门房" else "第 " + i + " 段。" }
        val runs = readerRuns(text.indices.toList()) { it != 1618 }
        assertEquals(text.indices.toList(), runs.flatten())
        assertTrue(runs.all { it.size in 1..READER_WINDOW })
        assertEquals(listOf(1618), runs.single { 1618 in it })
        val bylines = mutableListOf<IntRange>()
        var offset = 0
        val blocks = text.mapIndexed { index, words ->
            val speaker = if (index % 2 == 0) "小桐" else ""
            val block = if (speaker.isEmpty()) words else {
                bylines += offset until offset + speaker.length
                speaker + "\n" + words
            }
            offset += block.length + 2
            block
        }
        val preview = ConversationPreview("摘要", true, blocks, bylines)
        assertEquals("摘要", preview.text(false))
        val turns = preview.turns()
        assertEquals(text, turns.map { it.text })
        assertEquals("小桐", turns[1618].title)
        val restored = turns.joinToString("\n\n") { listOfNotNull(it.title, it.text).joinToString("\n") }
        assertEquals(preview.text(true), restored)
        assertEquals("🧭临时证\n门房", ConversationPreview("片段", false, listOf(text[1618])).turns().single().text)
    }

    @Test fun searchMarksUseTheSameOffsetsAsTheUnaffectedCopy() {
        val text = "[9:05:11 AM] 🧭北门"
        val start = text.indexOf("北")
        val row = ReaderRow("match", text, marks = listOf(start until text.length))
        assertEquals(listOf(listOf(15, 17)), row.fields(0)["marks"])
        assertEquals(text, row.fields(0)["text"])
    }

    @Test fun findInConversationTreatsPunctuationLiterallyAndCountsSentencesOnlyOnce() {
        val rows = listOf("纸月亮和纸船", "门口摆 A.B 展牌。", "纸张要收回。", "a/b", "月亮🌙")
        assertEquals(listOf(0, 2), conversationMatches(rows.size, " 纸 ", rows::get))
        assertEquals(listOf(1), conversationMatches(rows.size, "a.b", rows::get))
        assertEquals(listOf(4), conversationMatches(rows.size, "🌙", rows::get))
        assertEquals(emptyList<Int>(), conversationMatches(rows.size, "  ") { error("must not scan") })
    }
}
