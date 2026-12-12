package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.editableTranscriptLine
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent

class TranscriptVisibilityTest {
    @get:Rule val compose = createComposeRule()

    @Test fun wrappingAtTheBottomRevealsTheWholeFieldAboveTheEditingBar() {
        val line = editableTranscriptLine("对方 1：六点见")
        var draft by mutableStateOf(ConversationLineDraft("sample", TranscriptLineCorrection("v1", 0, line.text), line.text))
        var saved: String? = null
        var height by mutableStateOf(324.dp)
        lateinit var save: String
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.25f)) {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        save = uiStrings().text(R.string.save)
                        Box(Modifier.size(300.dp, height).testTag("viewport")) {
                            TranscriptEditorLayout(actions = {
                                TranscriptEditorActions(false, draft.canSave(line), {}, { saved = draft.input })
                            }) { viewportHeight ->
                                LazyColumn {
                                    item { Spacer(Modifier.height(148.dp)) }
                                    item {
                                        ConversationInlineEditor(draft, line, busy = false, error = false, viewportHeight = viewportHeight,
                                            onChange = { draft = draft.copy(input = it) }, onSave = { saved = draft.input })
                                    }
                                    item { Spacer(Modifier.height(240.dp)) }
                                }
                            }
                        }
                    }
                }
            }
        }
        val field = compose.onNode(hasSetTextAction())
        val action = compose.onNodeWithText(save)
        action.assertIsNotEnabled()
        val replacement = "我们改到七点在图书馆门口见。".repeat(8)
        field.assertIsFocused().performTextReplacement(replacement)
        for (available in listOf(324.dp, 132.dp, 324.dp)) {
            height = available
            compose.waitForIdle()
            val rect = field.assertIsFocused().getUnclippedBoundsInRoot()
            val viewport = compose.onNodeWithTag("viewport").getUnclippedBoundsInRoot()
            val saveArea = action.getUnclippedBoundsInRoot()
            assertTrue(rect.top >= viewport.top)
            assertTrue(rect.bottom <= saveArea.top)
            assertTrue(saveArea.bottom <= viewport.bottom)
        }
        action.assertIsDisplayed().assertIsEnabled().performClick()
        assertEquals(replacement, saved)
    }
}
