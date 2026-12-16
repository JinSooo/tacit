package top.jinso.tacit.ui

import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.CallApp
import top.jinso.tacit.audio.TrialStage
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

/** Synthetic UI callbacks. No real pairing authorizations or recording. */
class CallTrialSettingsDeviceTest {
    @get:Rule val compose = createComposeRule()
    private val voice = CallApp("com.tencent.mm", 10011, "Voice", 1L)
    private val meeting = CallApp("com.tencent.wemeet.app", 10012, "Conference", 2L)

    private lateinit var strings: UiStrings
    private var stage by mutableStateOf(TrialStage.Idle)
    private var paired by mutableStateOf(false)
    private var installed = listOf(voice, meeting)
    private val approvals = mutableListOf<Pair<Int?, List<CallApp>>>()
    private var openedGuide = false
    private var openedSettings = false
    private var openedNotifications = false

    private fun render(
        dark: Boolean = false, requirement: () -> TrialStage? = { null },
        request: () -> Boolean = { fail(); false },
        pair: (Int, String) -> Unit = { _, _ -> fail() },
        start: (Int?) -> TrialStage = { TrialStage.Waiting },
    ) {
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(if (dark) DisplayMode.DARK else DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    strings = uiStrings()
                    top.jinso.tacit.ui.components.GroupCard {
                        CallRecordingRow(stage, paired, { installed }, request, pair,
                            onEnable = { port, apps -> approvals += port to apps; stage = start(port) },
                            onCancel = { stage = TrialStage.Idle }, onSettings = { openedSettings = true },
                            onNotifications = { openedNotifications = true }, onGuide = { openedGuide = true },
                            requirement = requirement)
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun action(id: Int) = compose.onNodeWithText(strings.text(id))
    private fun tap(id: Int) = action(id).performScrollTo().performClick()
    private fun dismiss() = compose.onNodeWithContentDescription(strings.text(R.string.cancel)).performClick()
    private fun toggle() = compose.onNode(isToggleable() and hasText(strings.text(R.string.trial_title)))

    @Test fun oneSwitchDescribesThePurposeAndDoesNotReopenTheGuideAfterEveryCall() {
        paired = true
        render(dark = true)
        compose.onAllNodes(isToggleable()).assertCountEquals(1)
        toggle().assertIsOff().assert(hasText(strings.text(R.string.trial_purpose)))
        action(R.string.trial_guide).assertDoesNotExist()
        compose.onNodeWithText(voice.title, substring = true).assertDoesNotExist()
        compose.onNodeWithText(meeting.title, substring = true).assertDoesNotExist()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        toggle().performClick().assertIsOn()
        action(R.string.trial_setup_title).assertDoesNotExist()
        action(R.string.trial_call_step).assertExists()
        action(R.string.trial_review_step).assertExists()
        tap(R.string.trial_done)
        repeat(2) {
            toggle().assertIsOn()
            compose.runOnIdle { stage = TrialStage.Recording }
            toggle().assertIsOn()
            compose.runOnIdle { stage = TrialStage.Waiting }
            action(R.string.trial_done).assertDoesNotExist()
        }
        compose.runOnIdle { assertEquals(listOf(null to installed), approvals) }
        toggle().performClick().assertIsOff()
        compose.runOnIdle { installed = listOf(meeting) }
        toggle().performClick().assertIsOn()
        tap(R.string.trial_done)
        compose.runOnIdle { assertEquals(listOf(meeting), approvals.last().second); stage = TrialStage.Recording }
        toggle().performClick().assertIsOff()
    }

    @Test fun theGuideShowsTheSequenceBeforeSendingAnyoneToAndroidAndCannotStartRecording() {
        render(request = { stage = TrialStage.EnterCode; true })
        toggle().assertIsOff().performClick()
        action(R.string.trial_access).assertExists()
        for (text in listOf(R.string.trial_wifi_step, R.string.trial_pair_hint, R.string.trial_return_step))
            action(text).assertExists()
        tap(R.string.trial_guide)
        compose.runOnIdle { assertTrue(openedGuide); assertFalse(openedSettings); assertTrue(approvals.isEmpty()) }
        dismiss()
        toggle().assertIsOff().performClick()
        tap(R.string.trial_pair_by_notice)
        compose.runOnIdle { assertTrue(openedSettings) }
        toggle().assertIsOff()
        compose.runOnIdle { paired = true; stage = TrialStage.Paired }
        toggle().assertIsOff()
        action(R.string.trial_paired_title).assertExists()
        action(R.string.trial_done).assertDoesNotExist()
        assertTrue(approvals.isEmpty())
        compose.runOnIdle { installed = listOf(voice) }
        tap(R.string.trial_enable)
        toggle().assertIsOn()
        assertEquals(listOf(null to listOf(voice)), approvals)
    }

    @Test fun pairingDoesNotAuthorizeRecordingOrReuseThePairingPort() {
        render(request = { stage = TrialStage.PairPortNeeded; false }, pair = { port, code ->
            assertEquals(33200, port)
            assertEquals(6, code.length)
            paired = true
            stage = TrialStage.Paired
        }, start = { if (it == null) TrialStage.PortNeeded else TrialStage.Waiting })
        val fields = compose.onAllNodes(hasSetTextAction())
        toggle().assertIsOff().performClick()
        fields.assertCountEquals(0)
        tap(R.string.trial_pair_by_notice)
        fields.assertCountEquals(2)
        fields[0].performTextInput("33200")
        fields[1].performTextInput("12345")
        action(R.string.trial_pair).assertIsNotEnabled()
        fields[1].performTextInput("6")
        tap(R.string.trial_pair)
        fields.assertCountEquals(0)
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
        tap(R.string.trial_enable)
        fields.assertCountEquals(0)
        tap(R.string.trial_manual_connection)
        fields.assertCountEquals(1)
        fields[0].performTextInput("44")
        action(R.string.retry).assertIsNotEnabled()
        fields[0].performTextInput("300")
        tap(R.string.retry)
        toggle().assertIsOn()
        fields.assertCountEquals(0)
        assertEquals(listOf(null, 44300), approvals.map { it.first })
    }

    @Test fun unsupportedPhoneOffersDocumentationWithoutRequestingAccess() {
        installed = emptyList()
        render()
        toggle().performClick().assertIsOff()
        action(R.string.trial_no_apps).assertExists()
        action(R.string.trial_pair_by_notice).assertDoesNotExist()
        tap(R.string.trial_guide)
        tap(R.string.trial_back_to_settings)
        toggle().assertIsOff()
        assertTrue(openedGuide)
        assertTrue(approvals.isEmpty())
        assertFalse(openedSettings)
    }

    @Test fun connectingIsNotReadyAndCanBeCancelled() {
        paired = true
        render(start = { TrialStage.Connecting })
        toggle().performClick().assertIsOff()
        action(R.string.trial_call_step).assertDoesNotExist()
        toggle().assert(hasText(strings.text(R.string.trial_connecting)))
        toggle().performClick().assertIsOff()
        assertEquals(TrialStage.Idle, stage)
        assertEquals(1, approvals.size)
    }

    @Test fun dailyRecordingAndNotificationsAreCheckedBeforeAskingForDebugging() {
        var missing: TrialStage? = TrialStage.RecorderNeeded
        render(requirement = { missing })
        toggle().performClick().assertIsOff()
        action(R.string.trial_need_recorder).assertExists()
        action(R.string.trial_access).assertDoesNotExist()
        tap(R.string.trial_back_to_settings)
        missing = TrialStage.NotificationNeeded
        toggle().performClick()
        tap(R.string.go_to_system_settings)
        assertTrue(openedNotifications)
        assertFalse(openedSettings)
        assertTrue(approvals.isEmpty())
        missing = null
        toggle().assertIsOff().performClick()
        action(R.string.trial_access).assertExists()
    }

    @Test fun returningFromWirelessSettingsNeedsANewTapAndNoPort() {
        paired = true
        render(start = { if (approvals.size == 1) TrialStage.PortNeeded else TrialStage.Waiting })
        toggle().performClick()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        action(R.string.trial_pair_hint).assertDoesNotExist()
        action(R.string.trial_reconnect_step).assertExists()
        tap(R.string.trial_developer_options)
        toggle().assertIsOff()
        assertTrue(openedSettings)
        assertEquals(1, approvals.size)
        toggle().performClick().assertIsOn()
        assertEquals(listOf(null, null), approvals.map { it.first })
    }

    @Test fun expiredCodesOfferRetryWithoutClaimingAConnection() {
        render(request = { stage = TrialStage.EnterCode; true })
        toggle().performClick()
        tap(R.string.trial_pair_by_notice)
        compose.runOnIdle { stage = TrialStage.PairFailed }
        action(R.string.trial_pair_failed).assertExists()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        dismiss()
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
    }
}
