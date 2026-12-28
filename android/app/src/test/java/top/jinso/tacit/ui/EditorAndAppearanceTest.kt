package top.jinso.tacit.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.editableTranscriptLine
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import java.io.File

class EditorAndAppearanceTest {
    @Test fun anUncommittedOrUnchangedNameMustNotInvalidateTheSummary() {
        val cases = JSONObject(File("../../schema/fixtures/conversation-participant-alias.json").readText()).getJSONArray("edits")
        val source = ConversationPointSource("sample", "revision", 0)
        for (i in 0 until cases.length()) {
            val example = cases.getJSONObject(i)
            val original = example.getString("original")
            val draft = ConversationAliasDraft(source, if (original.isEmpty()) null else "previous", original)
            assertEquals(example.getBoolean("save"), draft.copy(input = example.getString("input")).canSave)
        }
    }

    @Test fun transcriptActionsRespectLineValidation() {
        val line = editableTranscriptLine("对方 1：六点见")
        val draft = ConversationLineDraft("sample", TranscriptLineCorrection("revision", 0, line.text), line.text)
        assertFalse(draft.canSave(line))
        assertFalse(draft.copy(input = " ").canSave(line))
        assertFalse(draft.copy(input = "七点\n见").canSave(line))
        assertTrue(draft.copy(input = "七点见").canSave(line))
    }

    @Test fun appearanceAcrossInstallAndUpgrade() {
        val cases = JSONArray(File("../../schema/fixtures/initial-appearance.json").readText())
        for (i in 0 until cases.length()) {
            val example = cases.getJSONObject(i)
            val saved = if (example.isNull("saved")) null else example.getString("saved")
            assertEquals(example.getString("expected"), DisplayMode.initial(saved, example.getBoolean("existing")).name.lowercase())
        }
    }

    @Test fun labelsRemainReadableWhileReversingTheAppearanceTransition() {
        fun contrast(a: Color, b: Color): Float {
            val first = a.luminance() + .05f
            val second = b.luminance() + .05f
            return maxOf(first, second) / minOf(first, second)
        }
        for (theme in ThemeAccent.entries) {
            assertEquals(paletteFor(theme, false), paletteAt(theme, 0f))
            assertEquals(paletteFor(theme, true), paletteAt(theme, 1f))
            for (step in 0..1000) {
                val p = paletteAt(theme, step / 1000f)
                for (surface in listOf(p.paper, p.raised)) {
                    for (text in listOf(p.ink, p.muted, p.readingBody)) {
                        assertTrue("Unreadable label at $step in $theme", contrast(text, surface) >= 4.5f)
                    }
                }
            }
        }
    }

    @Test fun followingTheSystemOnlyMirrorsWhenThePaperActuallyChanges() {
        for (systemDark in listOf(false, true)) {
            val matching = if (systemDark) DisplayMode.DARK else DisplayMode.LIGHT
            val opposite = if (systemDark) DisplayMode.LIGHT else DisplayMode.DARK
            assertFalse(DisplayMode.SYSTEM.changesPaperTo(matching, systemDark))
            assertFalse(matching.changesPaperTo(DisplayMode.SYSTEM, systemDark))
            assertTrue(DisplayMode.SYSTEM.changesPaperTo(opposite, systemDark))
            assertTrue(opposite.changesPaperTo(DisplayMode.SYSTEM, systemDark))
            assertTrue(matching.changesPaperTo(opposite, systemDark))
            for (mode in DisplayMode.entries) assertFalse(mode.changesPaperTo(mode, systemDark))
        }
    }
}
