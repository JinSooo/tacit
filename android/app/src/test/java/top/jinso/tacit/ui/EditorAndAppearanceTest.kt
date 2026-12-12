package top.jinso.tacit.ui

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.editableTranscriptLine
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.DisplayMode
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
}
