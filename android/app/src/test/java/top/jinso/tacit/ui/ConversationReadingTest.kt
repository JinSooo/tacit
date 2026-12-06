package top.jinso.tacit.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings

class ConversationReadingTest {
    @Test fun originalSourceHighlightsTheEntireLocalizedLine() {
        val strings = TestStrings(AppLang.EN)
        val style = SpanStyle(background = Color.Yellow)
        val samples = listOf(
            "[10:00:00] 我：嗯" to "[10:00:00] Me：嗯",
            "[10:00:01] 对方 1：好" to "[10:00:01] Speaker 1：好",
        )
        for ((raw, expected) in samples) {
            val rendered = originalSourceText(raw, AppLang.EN, strings, style)
            assertEquals(expected, rendered.text)
            val span = rendered.spanStyles.single()
            assertEquals(0, span.start)
            assertEquals(expected.length, span.end)
            assertEquals(style, span.item)
        }
    }
}
