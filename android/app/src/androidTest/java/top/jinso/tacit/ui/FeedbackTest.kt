package top.jinso.tacit.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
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

    @Test fun readingPagesDoNotShowTwoBodiesEvenWhenReversed() {
        var detail by mutableStateOf(false)
        var matched by mutableStateOf(true)
        lateinit var view: View
        render {
            view = LocalView.current
            Box(Modifier.size(160.dp).background(Color.White).testTag("pages")) {
                PageStack(Page(if (detail) PageKind.TIMELINE else PageKind.HOME)) { page ->
                    val open = page.kind == PageKind.TIMELINE
                    Box(Modifier.fillMaxSize().background(Color.White)) {
                        // Stand-ins for text at independent sample points and the travelling heading.
                        Spacer(Modifier.align(if (open) Alignment.BottomCenter else Alignment.TopCenter)
                            .size(96.dp, 32.dp).background(Color.Black))
                        Spacer(Modifier.align(if (open) Alignment.CenterStart else Alignment.CenterEnd)
                            .pageOrigin(if (matched || open) "proof" else "other").size(24.dp).background(Color.Black))
                    }
                }
            }
        }
        fun checkFrame(ms: Long, expected: Boolean? = null) {
            compose.waitForIdle()
            compose.mainClock.advanceTimeBy(ms)
            val region = compose.onNodeWithTag("pages").fetchSemanticsNode().boundsInRoot
            val image = Bitmap.createBitmap(region.width.toInt(), region.height.toInt(), Bitmap.Config.ARGB_8888)
            compose.runOnUiThread { view.draw(Canvas(image).apply { translate(-region.left, -region.top) }) }
            val w = image.width
            val h = image.height
            fun ink(x: Int, y: Int) = android.graphics.Color.red(image.getPixel(x, y)) < 252
            val list = ink(w / 2, h / 10)
            val body = ink(w / 2, h * 9 / 10)
            val heading = (0 until w).filter { ink(it, h / 2) }
            image.recycle()
            assertTrue("Two pages at +${ms}ms", !list || !body)
            assertTrue("Missing heading at +${ms}ms", heading.isNotEmpty())
            assertEquals("Two headings at +${ms}ms", heading.last() - heading.first() + 1, heading.size)
            if (heading.first() > w / 10 && heading.last() < w * 9 / 10) {
                assertTrue("A moving title crosses text at +${ms}ms", !list && !body)
            }
            if (expected != null) assertEquals(expected, body)
        }
        duringTransition {
            for ((reduce, match) in listOf(false to true, true to true, false to false)) {
                compose.runOnIdle { reduced = reduce; matched = match }
                checkFrame(64, false)
                compose.runOnIdle { detail = true }
                checkFrame(80)
                checkFrame(32)
                checkFrame(480, true)
                compose.runOnIdle { detail = false }
                checkFrame(112)
                compose.runOnIdle { detail = true }
                checkFrame(48)
                compose.runOnIdle { detail = false }
                checkFrame(80)
                checkFrame(32)
                checkFrame(480, false)
            }
        }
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

    @Test fun monthYearAndDeviceChangesLeaveTheNextRowInPlaceAtLargeType() = checkDateBarPositions(1.6f)

    @Test fun longDatesDoNotPushNavigationDownAtAccessibilitySizes() = checkDateBarPositions(3.1f)

    @Test fun fiveControlsKeepTheirHitAreasWhenTheYearNeedsItsOwnLine() =
        checkDateBarPositions(2.5f, allTools = true)

    private fun checkDateBarPositions(fontScale: Float, allTools: Boolean = false) {
        val today = LocalDate.of(2026, 1, 2)
        var date by mutableStateOf(today)
        render(fontScale) {
            val devices = if (date == today) listOf("android") else listOf("android", "mac")
            val action: (() -> Unit)? = if (allTools) ({}) else null
            TimelineDateBar(date, today, devices, null, {}, {}, {}, {}, date.minusDays(1), today.takeIf { date < it },
                onImport = action, onAsk = action) { date = it }
            Text("Next row")
        }
        val row = compose.onNodeWithText("Next row")
        val search = compose.onNodeWithContentDescription(strings.text(R.string.search))
        val previous = compose.onNodeWithContentDescription(strings.text(R.string.previous_day))
        val position = row.getUnclippedBoundsInRoot().top
        val button = search.getUnclippedBoundsInRoot()
        val arrow = previous.getUnclippedBoundsInRoot()
        compose.runOnIdle { date = LocalDate.of(2025, 9, 28) }
        compose.onNodeWithContentDescription(strings.text(R.string.device_filter)).assertIsDisplayed()
        if (allTools) {
            listOf(R.string.media_import, R.string.ask_records, R.string.device_filter, R.string.search, R.string.settings)
                .forEach { label ->
                    compose.onNodeWithContentDescription(strings.text(label)).assertIsDisplayed()
                        .assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)
                }
        }
        assertEquals(position, row.getUnclippedBoundsInRoot().top)
        assertEquals(button, search.getUnclippedBoundsInRoot())
        assertEquals(arrow, previous.getUnclippedBoundsInRoot())
        previous.assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp).performClick()
        compose.runOnIdle { assertEquals(LocalDate.of(2025, 9, 27), date) }
    }
}
