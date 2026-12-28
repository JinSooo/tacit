package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.SettingsRow
import top.jinso.tacit.ui.components.recordingCapsule
import java.time.LocalDate

/** Only local state and sample text. No preferences, microphone, clipboard or device connection. */
class FeedbackTest {
    @get:Rule val compose = createComposeRule()
    private lateinit var strings: UiStrings
    private var reduced by mutableStateOf(false)
    private var mode by mutableStateOf(DisplayMode.LIGHT)

    private fun render(fontScale: Float = 1f, content: @Composable (Appearance) -> Unit) {
        compose.setContent {
            val appearance = Appearance(mode, ThemeAccent.ULTRAMARINE)
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                ProvideUiLocalization {
                    strings = uiStrings()
                    TacitTheme(appearance) {
                        CompositionLocalProvider(LocalReduceMotion provides reduced) {
                            Column(Modifier.width(292.dp)) { content(appearance) }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun duringTransition(block: () -> Unit) {
        compose.waitForIdle()
        compose.mainClock.autoAdvance = false
        try { block() } finally { compose.mainClock.autoAdvance = true }
    }

    private fun nextFrame() {
        // Flush the input event and snapshot notification before advancing the paused frame clock.
        compose.waitForIdle()
        compose.mainClock.advanceTimeByFrame()
    }

    @Test fun theRecordingRowRetargetsAsOneSwitchBeforeItsTrackSettles() {
        var enabled by mutableStateOf(false)
        var taps = 0
        render {
            SettingsRow(strings.text(R.string.recording), checked = enabled, onClick = {
                taps++
                enabled = !enabled
            }) { RecordingSwitch(enabled) }
        }
        val row = compose.onNode(isToggleable()).assertIsOff().assertHeightIsAtLeast(48.dp)
            .assert(hasText(strings.text(R.string.recording)))
        val bounds = row.getUnclippedBoundsInRoot()
        duringTransition {
            row.performClick()
            nextFrame()
            row.assertIsOn().performClick()
            nextFrame()
            row.assertIsOff()
            assertEquals(bounds, row.getUnclippedBoundsInRoot())
        }
        compose.runOnIdle { assertEquals(2, taps) }
    }

    @Test fun aPauseAlreadyInProgressDoesNotReplayOnReturnOrWithReducedMotion() {
        var visible by mutableStateOf(false)
        var paused by mutableStateOf(true)
        lateinit var width: State<Float>
        render {
            width = recordingCapsule(active = paused, visible = visible)
            if (visible && paused) NoticeText(strings.text(R.string.recording_speaker_playing), width)
        }
        val pause = compose.onNodeWithText(strings.text(R.string.recording_speaker_playing))
        duringTransition {
            compose.runOnIdle { visible = true }
            nextFrame()
            pause.assertIsDisplayed()
            compose.runOnIdle { assertEquals(1f, width.value); paused = false }
            nextFrame()
            pause.assertDoesNotExist()
            compose.runOnIdle { reduced = true }
            nextFrame()
            compose.runOnIdle { assertEquals(0f, width.value); paused = true }
            nextFrame()
            compose.runOnIdle { assertEquals(1f, width.value) }
        }
    }

    @Test fun aSecondAppearanceTapWinsAndExternalChangesDoNotWriteBack() {
        val choices = mutableListOf<DisplayMode>()
        render(1.6f) { appearance ->
            DisplayModeChoices(appearance) { mode = it; choices.add(it) }
        }
        fun choice(id: Int) = compose.onNodeWithContentDescription(strings.text(id))
        duringTransition {
            choice(R.string.appearance_dark).performClick()
            nextFrame()
            choice(R.string.appearance_dark).assertIsSelected()
            choice(R.string.appearance_light).performClick()
            nextFrame()
            choice(R.string.appearance_light).assertIsSelected()
            compose.runOnIdle { reduced = true; mode = DisplayMode.SYSTEM }
            nextFrame()
            choice(R.string.appearance_system).assertIsSelected()
        }
        compose.runOnIdle { assertEquals(listOf(DisplayMode.DARK, DisplayMode.LIGHT), choices) }
    }

    @Test fun clearingSearchImmediatelyRemovesBothActionsAndKeepsTheEditorFocused() {
        var query by mutableStateOf("")
        render {
            ConversationSearchInput(query, { query = it }, canAsk = true, canSubmit = true,
                onAsk = { error("unexpected ask") }, onBack = {}, onSearch = {},
                placeholder = strings.text(R.string.search_phone_and_timeline))
        }
        val editor = compose.onNode(hasSetTextAction()).assertHeightIsAtLeast(48.dp)
        val clear = compose.onNodeWithContentDescription(strings.text(R.string.clear_search))
        val ask = compose.onNodeWithText(strings.text(R.string.ask))
        editor.performClick().performTextInput("paper")
        duringTransition {
            ask.assertHasClickAction()
            clear.performClick()
            nextFrame()
            clear.assertDoesNotExist()
            ask.assertDoesNotExist()
            editor.assertIsFocused().assertTextEquals("")
        }
    }

    @Test fun theFullSearchScopeAtDoubleTextSizeLeavesTheBackButtonInPlace() {
        var query by mutableStateOf("")
        render(2f) {
            val focus = remember { FocusRequester() }
            LaunchedEffect(Unit) { focus.requestFocus() }
            ConversationSearchInput(query, { query = it }, Modifier.focusRequester(focus),
                canAsk = true, canSubmit = true, onAsk = {}, onBack = {}, onSearch = {},
                placeholder = strings.text(R.string.search_phone_and_timeline))
        }
        val back = compose.onNodeWithContentDescription(strings.text(R.string.back))
        val bounds = back.getUnclippedBoundsInRoot()
        val editor = compose.onNode(hasSetTextAction() and hasContentDescription(strings.text(R.string.search_phone_and_timeline)))
        editor.assertIsFocused().performTextInput("paper")
        editor.assertIsFocused().assertTextEquals("paper")
        assertEquals(bounds, back.getUnclippedBoundsInRoot())
        compose.onNodeWithContentDescription(strings.text(R.string.clear_search)).performClick()
        assertEquals(bounds, back.getUnclippedBoundsInRoot())
    }

    @Test fun reversingAnExpansionOnlyLeavesOneCopyOfThePoints() {
        val point = "Compare two paper samples."
        render { ConversationOverview("Check the proofs.", 2) { Text(point); Text("Check the binding.") } }
        val closed = compose.onNode(hasStateDescription(strings.text(R.string.minor_items_collapsed)))
        val open = compose.onNode(hasStateDescription(strings.text(R.string.minor_items_expanded)))
        duringTransition {
            closed.assertHeightIsAtLeast(48.dp).performClick()
            nextFrame()
            compose.mainClock.advanceTimeBy(48)
            open.performClick()
            nextFrame()
            compose.mainClock.advanceTimeBy(32)
            closed.performClick()
            nextFrame()
            open.assertHasClickAction()
        }
        compose.onNodeWithText(point).assertIsDisplayed()
        compose.runOnIdle { reduced = true }
        open.performClick()
        compose.onNodeWithText(point).assertDoesNotExist()
    }

    @Test fun monthYearAndDeviceChangesLeaveTheNextRowInPlaceAtLargeType() {
        val today = LocalDate.of(2026, 1, 2)
        var date by mutableStateOf(today)
        render(1.6f) {
            val devices = if (date == today) listOf("android") else listOf("android", "mac")
            TimelineDateBar(date, today, devices, null, {}, {}, {}, {})
            Text("Next row")
        }
        val row = compose.onNodeWithText("Next row")
        val search = compose.onNodeWithContentDescription(strings.text(R.string.search))
        val position = row.getUnclippedBoundsInRoot().top
        val button = search.getUnclippedBoundsInRoot()
        compose.runOnIdle { date = LocalDate.of(2025, 9, 28) }
        compose.onNodeWithContentDescription(strings.text(R.string.device_filter)).assertIsDisplayed()
        assertEquals(position, row.getUnclippedBoundsInRoot().top)
        assertEquals(button, search.getUnclippedBoundsInRoot())
    }
}
