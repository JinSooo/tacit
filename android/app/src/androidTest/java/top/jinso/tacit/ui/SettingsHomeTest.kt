package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.BuildConfig
import top.jinso.tacit.R
import top.jinso.tacit.audio.Interview
import top.jinso.tacit.data.AppUpdate
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.data.UpdateCheck.Install
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.GroupCard

class SettingsHomeTest {
    @get:Rule val compose = createComposeRule()
    private lateinit var strings: UiStrings

    private fun show(content: @Composable () -> Unit) {
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp).padding(16.dp)) {
                        GroupCard(content = { content() })
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    @Test fun interviewNeedsAnExplicitStartAndThePerTakeChoiceLeavesTheFutureDefaultAlone() {
        var future = false
        var active by mutableStateOf<Interview?>(null)
        val starts = mutableListOf<Boolean>()
        val stops = mutableListOf<String>()
        lateinit var usual: String
        show {
            usual = uiStrings().text(R.string.interview_daily_retention, uiFormat().retentionLabel(7))
            InterviewRecordingRow(active, { future }, start = { keep ->
                starts += keep
                active = Interview("take-${starts.size}", 1L, 2000L, keep)
                true
            }, end = { id -> stops += id; active = null }, notify = { fail(it) }, days = 7)
        }
        fun startDialog() = compose.onNodeWithText(strings.text(R.string.interview_start)).assertIsDisplayed().performClick()
        fun toggle() = compose.onNodeWithText(strings.text(R.string.interview_keep_this))
        fun confirm() = compose.onNode(hasText(strings.text(R.string.interview_start)) and hasClickAction() and
            hasAnyAncestor(isDialog())).performClick()
        fun stop() = compose.onNodeWithText(strings.text(R.string.interview_end)).assertIsDisplayed().performClick()
        startDialog()
        compose.onNodeWithText(usual).assertIsDisplayed()
        toggle().assertIsOff().performClick()
        compose.onNodeWithText(usual).assertDoesNotExist()
        compose.onNodeWithText(strings.text(R.string.interview_keep_hint)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.cancel)).performClick()
        compose.runOnIdle { assertTrue(starts.isEmpty()) }
        startDialog()
        toggle().assertIsOff().performClick()
        confirm()
        compose.onNodeWithText(strings.text(R.string.interview_keeping)).assertIsDisplayed()
        stop()
        compose.runOnIdle { future = true }
        startDialog()
        toggle().assertIsOn().performClick()
        confirm()
        compose.onNodeWithText(usual).assertIsDisplayed()
        stop()
        startDialog()
        toggle().assertIsOn()
        confirm()
        stop()
        compose.runOnIdle {
            assertEquals(listOf(true, false, true), starts)
            assertEquals(listOf("take-1", "take-2", "take-3"), stops)
        }
    }

    @Test fun theSameRowsOpenBeforeDuringAndAfterSetup() {
        var state by mutableStateOf(RecordingSettingsStatus(null, null, false, null, null, 0))
        val opened = mutableListOf<String>()
        show { RecordingSettingsRows(state) { opened.add(it) } }
        fun checkRows() {
            opened.clear()
            for (id in listOf(R.string.transcription_method, R.string.ai_summaries, R.string.saved_voices, R.string.background_operation)) {
                compose.onNodeWithText(strings.text(id)).assertIsDisplayed().performClick()
            }
            assertEquals(listOf(SettingsRoutes.SPEECH, SettingsRoutes.SUMMARY, SettingsRoutes.VOICES, SettingsRoutes.BACKGROUND), opened)
        }
        checkRows()
        compose.onNodeWithText(strings.text(R.string.models_not_ready)).assertDoesNotExist()
        val problems = strings.quantity(R.plurals.setup_problem_count, 2, countLabel(2))
        compose.runOnIdle { state = RecordingSettingsStatus(false, false, false, "sample-model", "Check the service", 2) }
        checkRows()
        compose.onNodeWithText(strings.text(R.string.models_not_ready)).assertIsDisplayed()
        compose.onNodeWithText("Check the service").assertIsDisplayed()
        compose.onNodeWithText("sample-model").assertDoesNotExist()
        compose.onNodeWithText(problems).assertIsDisplayed()
        compose.runOnIdle { state = state.copy(preparing = true) }
        compose.onNodeWithText(strings.text(R.string.models_in_progress)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.models_not_ready)).assertDoesNotExist()
        compose.runOnIdle { state = RecordingSettingsStatus(false, true, false, "sample-model", null, 0) }
        checkRows()
        compose.onNodeWithText(strings.text(R.string.transcription_on_device)).assertIsDisplayed()
        compose.onNodeWithText("sample-model").assertIsDisplayed()
        compose.onNodeWithText("Check the service").assertDoesNotExist()
        compose.onNodeWithText(problems).assertDoesNotExist()
        compose.runOnIdle { state = state.copy(cloud = true) }
        compose.onNodeWithText(strings.text(R.string.transcription_cloud)).assertIsDisplayed()
    }

    @Test fun failedSummaryReadLeavesNavigationAndInPlaceRetryAvailable() {
        var failed by mutableStateOf(true)
        val opened = mutableListOf<String>()
        show {
            val status = RecordingSettingsStatus(false, true, false,
                if (failed) null else "paper-lamp",
                if (failed) strings.text(R.string.summary_settings_unavailable) else null, 0,
                retrySummary = if (failed) ({ failed = false }) else null)
            RecordingSettingsRows(status) { opened.add(it) }
        }
        compose.onNodeWithText(strings.text(R.string.summary_settings_unavailable)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.transcription_method)).performClick()
        compose.onNodeWithText(strings.text(R.string.ai_summaries)).performClick()
        assertEquals(listOf(SettingsRoutes.SPEECH, SettingsRoutes.SUMMARY), opened)
        compose.onNodeWithText(strings.text(R.string.retry)).performClick()
        compose.onNodeWithText("paper-lamp").assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.summary_settings_unavailable)).assertDoesNotExist()
        compose.onNodeWithText(strings.text(R.string.retry)).assertDoesNotExist()
    }

    @Test fun installedVersionStaysBelowItsHeadingWhenTheDownloadActionWraps() {
        val update = AppUpdate("12.34.56", "https://example.invalid/release")
        var started = false
        show {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.6f)) {
                Column(Modifier.fillMaxWidth().testTag("panel")) {
                    UpdateStatus(update, Install.Idle, Modifier.padding(horizontal = 12.dp), home = false,
                        start = { started = true }, cancel = { fail() }, skip = { fail() })
                }
            }
        }
        val heading = compose.onNodeWithText(strings.text(R.string.software_update)).getUnclippedBoundsInRoot()
        val version = compose.onNodeWithText(strings.text(R.string.current_version, BuildConfig.VERSION_NAME))
            .assertIsDisplayed().getUnclippedBoundsInRoot()
        val button = compose.onNodeWithText(strings.text(R.string.download_version, update.version)).assertIsDisplayed()
        val action = button.getUnclippedBoundsInRoot()
        val panel = compose.onNodeWithTag("panel").getUnclippedBoundsInRoot()
        assertTrue(heading.bottom <= version.top && heading.left == version.left)
        assertTrue(version.right <= panel.right && action.right <= panel.right)
        assertTrue(version.bottom <= action.top || maxOf(version.right, heading.right) <= action.left)
        button.performClick()
        assertTrue(started)
    }
}
