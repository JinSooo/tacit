package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent

/** Isolated composables. No microphone, device data, real deletion callbacks or service connections. */
class ReaderActionsTest {
    @get:Rule val compose = createComposeRule()

    private fun render(content: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE), content)
                }
            }
        }
    }

    @Test fun slowOpenReleasesTheStartingWindowForProgressAndRecovery() {
        var failed by mutableStateOf(false)
        render {
            if (failed) Text("Retry")
            else if (!waitingForFirstContent()) Text("Opening")
        }
        compose.onNodeWithText("Opening").assertIsDisplayed()
        failed = true
        compose.onNodeWithText("Retry").assertIsDisplayed()
    }

    @Test fun theSelectedPeriodAndSyncedWarningReachTheSameConfirmation() {
        val now = 1_800_000_000_000L
        val periods = listOf(15L, 60L, 180L)
        var confirmed: Long? = null
        var dismissed = false
        lateinit var choices: List<String>
        lateinit var warning: String
        lateinit var confirm: String
        render {
            val strings = uiStrings()
            val format = uiFormat()
            choices = periods.map { strings.text(R.string.last_duration, format.durationLabel(it * 60_000)) }
            warning = strings.text(R.string.delete_recent_recordings_connected, format.clock(now - 180 * 60_000).replace(' ', '\u00a0'))
            confirm = strings.text(R.string.delete_permanently)
            RecentRecordingDialog(now, connected = true, onDismiss = { dismissed = true }) { confirmed = it }
        }
        for (choice in choices) {
            compose.onNodeWithText(choice).performScrollTo().assertIsDisplayed().performClick().assertIsSelected()
        }
        compose.onNodeWithText(warning).performScrollTo().assertIsDisplayed()
        assertNull(confirmed)
        compose.onNodeWithText(confirm).performScrollTo().assertIsDisplayed().performClick()
        assertEquals(now - 180 * 60_000, confirmed)
        assertFalse(dismissed)
    }

    @Test fun landscapeKeyboardLeavesAnEntireLineAndBothActions() {
        lateinit var save: String
        lateinit var cancel: String
        render {
            save = uiStrings().text(R.string.save)
            cancel = uiStrings().text(R.string.cancel)
            Box(Modifier.requiredSize(568.dp, 96.dp).testTag("landscape")) {
                TranscriptEditorLayout(actions = {
                    TranscriptEditorActions(false, true, {}, {})
                }) { Box(Modifier.fillMaxSize().testTag("text")) }
            }
        }
        val area = compose.onNodeWithTag("landscape").getUnclippedBoundsInRoot()
        val text = compose.onNodeWithTag("text").getUnclippedBoundsInRoot()
        assertEquals(area.top, text.top)
        assertEquals(area.bottom, text.bottom)
        for (label in listOf(cancel, save)) {
            val action = compose.onNodeWithText(label).getUnclippedBoundsInRoot()
            assertTrue(action.left >= text.right && action.right <= area.right)
            assertTrue(action.top >= area.top && action.bottom <= area.bottom)
        }
    }

    @Test fun shortViewportLeavesTheEditorActionsReachableWhileScrolling() {
        var valid by mutableStateOf(false)
        var saved = 0
        var cancelled = 0
        lateinit var save: String
        lateinit var cancel: String
        render {
            save = uiStrings().text(R.string.save)
            cancel = uiStrings().text(R.string.cancel)
            Box(Modifier.size(300.dp, 164.dp)) {
                TranscriptEditorLayout(actions = {
                    TranscriptEditorActions(false, valid, { cancelled++ }, { saved++ })
                }) {
                    LazyColumn { items(32) { Text("Line $it") } }
                }
            }
        }
        compose.onNodeWithText(save).assertIsDisplayed().assertIsNotEnabled()
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(31)
        compose.onNodeWithText(cancel).assertIsDisplayed().performClick()
        valid = true
        compose.onNodeWithText(save).assertIsDisplayed().assertIsEnabled().performClick()
        assertEquals(1, saved)
        assertEquals(1, cancelled)
    }

    @Test fun shareSendsOnlyTheVisibleChoiceAfterConfirmation() {
        val preview = ConversationPreview("Brief.", true, listOf("Longer original.", "Final line."))
        var shared: String? = null
        lateinit var all: String
        lateinit var confirm: String
        render {
            all = uiStrings().text(R.string.share_readable_all)
            confirm = uiStrings().text(R.string.share)
            ConversationShareDialog(preview, false, { error("dismissed") }) { shared = it }
        }
        compose.onNodeWithText("Brief.").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(all).performScrollTo().performClick()
        assertNull(shared)
        compose.onNodeWithText("Brief.").assertDoesNotExist()
        compose.onNodeWithText(preview.text(true)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(confirm).performScrollTo().performClick()
        assertEquals(preview.text(true), shared)
    }
}
