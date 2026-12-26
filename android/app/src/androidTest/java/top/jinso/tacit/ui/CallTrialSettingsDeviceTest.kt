package top.jinso.tacit.ui

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.CallApp
import top.jinso.tacit.audio.CallRestore
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.CallAudioWarning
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
    private var recovery by mutableStateOf<CallRestore?>(null)
    private var installed = listOf(voice, meeting)
    private val approvals = mutableListOf<Pair<Int?, List<CallApp>>>()
    private var openedGuide = false
    private var openedSettings = false
    private var openedSplit = false
    private var retried = 0
    private var replacements = 0
    private var openedNotifications = false
    private var wifi = true
    private var openedWifi = false

    private fun render(
        dark: Boolean = false, requirement: () -> TrialStage? = { null },
        restoration: StateRestorationTester? = null,
        request: () -> Boolean = { fail(); false },
        pair: (Int?, String) -> Unit = { _, _ -> fail() },
        start: (Int?) -> TrialStage = { TrialStage.Waiting },
    ) {
        val content: @Composable () -> Unit = {
            ProvideUiLocalization {
                TacitTheme(Appearance(if (dark) DisplayMode.DARK else DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    strings = uiStrings()
                    top.jinso.tacit.ui.components.GroupCard {
                        CallRecordingRow(stage, paired, { installed }, request, pair,
                            onEnable = { port, apps -> approvals += port to apps; stage = start(port) },
                            recovery = recovery,
                            onCancel = { recovery = null; stage = TrialStage.Idle },
                            onRetryRecovery = { retried++; recovery = CallRestore.Connecting },
                            onReplacePairing = { replacements++; recovery = null; stage = TrialStage.Idle; true },
                            onSettings = { if (it) openedSplit = true else openedSettings = true },
                            onSwitchFromNotice = {
                                assertEquals(TrialStage.EnterCode, stage)
                                stage = TrialStage.ManualPair
                            },
                            onNotifications = { openedNotifications = true }, onGuide = { openedGuide = true },
                            requirement = requirement, wifiConnected = { wifi }, onWifi = { openedWifi = true })
                    }
                }
            }
        }
        if (restoration == null) compose.setContent(content) else restoration.setContent {
            val density = LocalDensity.current.density
            CompositionLocalProvider(LocalDensity provides Density(density * 1.35f, 1.45f), content = content)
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

    @Test fun storageErrorsDoNotShowATurnedOffSwitchUntilStopSucceeds() {
        paired = true
        recovery = CallRestore.StopNotSaved
        render(start = { TrialStage.StartNotSaved })
        compose.onAllNodes(isToggleable()).assertCountEquals(1)
        toggle().assertIsOn().assert(hasText(strings.text(R.string.trial_stop_not_saved)))
        toggle().performClick().assertIsOff()
        compose.runOnIdle { assertTrue(approvals.isEmpty()) }
        toggle().performClick().assertIsOff().assert(hasText(strings.text(R.string.trial_start_not_saved)))
        action(R.string.trial_done).assertDoesNotExist()
    }

    @Test fun aSavedSwitchCanBeStoppedOfflineAndAutomaticSuccessDoesNotOpenTheGuide() {
        paired = true
        recovery = CallRestore.Wifi
        render()
        compose.onAllNodes(isToggleable()).assertCountEquals(1)
        toggle().assertIsOn().assert(hasText(strings.text(R.string.trial_restore_wifi)))
        action(R.string.trial_wifi_settings).performClick()
        compose.runOnIdle {
            assertTrue(openedWifi)
            recovery = CallRestore.Connecting
            stage = TrialStage.Connecting
        }
        toggle().assertIsOn().assert(hasText(strings.text(R.string.trial_restoring)))
        compose.runOnIdle { recovery = CallRestore.Wireless; stage = TrialStage.PortNeeded }
        action(R.string.trial_retry_enable).assertDoesNotExist()
        action(R.string.trial_developer_options).performClick()
        compose.runOnIdle {
            assertTrue(openedSettings)
            recovery = null
            stage = TrialStage.Waiting
        }
        toggle().assertIsOn()
        action(R.string.trial_done).assertDoesNotExist()
        compose.runOnIdle { recovery = CallRestore.Wifi; stage = TrialStage.Interrupted }
        toggle().performClick().assertIsOff()
        action(R.string.trial_wifi_settings).assertDoesNotExist()
        compose.runOnIdle { assertTrue(approvals.isEmpty()) }
    }

    @Test fun aLostAuthorizationExplainsTheProblemBeforeOfferingPairing() {
        paired = true
        recovery = CallRestore.Pair
        stage = TrialStage.PairFailed
        render()
        toggle().assertIsOn().assert(hasText(strings.text(R.string.trial_restore_pair)))
        action(R.string.trial_pair_by_notice).assertDoesNotExist()
        action(R.string.trial_pair_again).performClick()
        toggle().assertIsOn()
        action(R.string.trial_pair_by_notice).assertExists()
        dismiss()
        toggle().assertIsOn().assert(hasText(strings.text(R.string.trial_restore_pair)))
        compose.runOnIdle { assertFalse(openedSettings); assertTrue(approvals.isEmpty()) }
    }

    @Test fun aFailedReconnectDoesNotDiscardConsentWhenTheGuideIsClosed() {
        paired = true
        recovery = CallRestore.Connection
        stage = TrialStage.ConnectionFailed
        render()
        action(R.string.trial_pair_again).performClick()
        tap(R.string.trial_split_pair)
        compose.runOnIdle { recovery = CallRestore.Connecting; stage = TrialStage.Connecting }
        compose.runOnIdle { recovery = CallRestore.Connection; stage = TrialStage.ConnectionFailed }
        action(R.string.trial_open_split).assertExists()
        dismiss()
        toggle().assertIsOn().assert(hasText(strings.text(R.string.trial_restore_failed)))
        action(R.string.retry).assertIsDisplayed().performClick()
        assertEquals(1, retried)
        assertEquals(0, replacements)
        compose.runOnIdle { stage = TrialStage.Waiting; recovery = null }
        toggle().assertIsOn()
        action(R.string.trial_done).assertDoesNotExist()
        assertTrue(approvals.isEmpty())
    }

    @Test fun automaticRecoveryClosesTheRepairFormEvenIfTheReminderClearsLast() {
        paired = true
        recovery = CallRestore.Connection
        stage = TrialStage.ConnectionFailed
        render()
        action(R.string.trial_pair_again).performClick()
        tap(R.string.trial_split_pair)
        compose.runOnIdle { recovery = CallRestore.Connecting; stage = TrialStage.Connecting }
        action(R.string.trial_open_split).assertExists()
        compose.runOnIdle { stage = TrialStage.Waiting }
        compose.runOnIdle { recovery = null }
        toggle().assertIsOn()
        action(R.string.trial_open_split).assertDoesNotExist()
        action(R.string.trial_done).assertDoesNotExist()
        assertEquals(0, replacements)
        assertTrue(approvals.isEmpty())
    }

    @Test fun requestingANewCodeEndsRecoveryAndPairingAloneNeverStartsRecording() {
        paired = true
        recovery = CallRestore.Pair
        stage = TrialStage.PairFailed
        render(request = { stage = TrialStage.EnterCode; true })
        action(R.string.trial_pair_again).performClick()
        assertEquals(0, replacements)
        tap(R.string.trial_pair_by_notice)
        toggle().assertIsOff()
        compose.runOnIdle {
            assertEquals(1, replacements)
            assertNull(recovery)
            stage = TrialStage.Paired
        }
        action(R.string.trial_paired_title).assertExists()
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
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

    @Test fun aPostedNoticeWithoutAReplyCanBeReplacedByInAppPairing() {
        render(request = { stage = TrialStage.EnterCode; true }, pair = { port, code ->
            assertNull(port)
            assertEquals("001234", code)
            paired = true
            stage = TrialStage.Paired
        })
        toggle().performClick()
        tap(R.string.trial_pair_by_notice)
        compose.runOnIdle { assertTrue(openedSettings); assertEquals(TrialStage.EnterCode, stage) }
        action(R.string.trial_split_pair).assertIsDisplayed().performClick()
        tap(R.string.trial_open_split)
        assertTrue(openedSplit)
        val fields = compose.onAllNodes(hasSetTextAction())
        fields.assertCountEquals(1)
        fields[0].performTextInput("00123")
        action(R.string.trial_pair).assertIsNotEnabled()
        fields[0].performTextInput("4")
        tap(R.string.trial_pair)
        fields.assertCountEquals(0)
        action(R.string.trial_paired_title).assertExists()
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
    }

    @Test fun splitPairingDoesNotNeedToPostANotificationFirst() {
        render(dark = true, pair = { port, _ -> assertNull(port); stage = TrialStage.PairPortNeeded })
        toggle().performClick()
        tap(R.string.trial_split_pair)
        action(R.string.trial_open_split).assertExists()
        assertFalse(openedSettings)
        val fields = compose.onAllNodes(hasSetTextAction())
        fields.assertCountEquals(1)
        fields[0].performTextInput("002345")
        tap(R.string.trial_pair)
        action(R.string.trial_manual_port_hint).assertExists()
        fields.assertCountEquals(2)
        fields[0].performTextInput("34567")
        action(R.string.trial_pair).assertIsNotEnabled()
        dismiss()
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
    }

    @Test fun resizingForSplitScreenRestoresTheFormButNeverThePairingDetails() {
        val restoration = StateRestorationTester(compose)
        stage = TrialStage.PairPortNeeded
        render(dark = true, restoration = restoration)
        val fields = compose.onAllNodes(hasSetTextAction())
        fields[0].performScrollTo().assertIsDisplayed().performTextInput("32109")
        fields[1].performScrollTo().assertIsDisplayed().performTextInput("001234")
        action(R.string.trial_pair).performScrollTo().assertIsDisplayed().assertIsEnabled()
        restoration.emulateSavedInstanceStateRestore()
        fields.assertCountEquals(2)
        fields[0].assertTextContains("")
        fields[1].assertTextContains("")
        action(R.string.trial_pair).performScrollTo().assertIsDisplayed().assertIsNotEnabled()
        assertTrue(approvals.isEmpty())
    }

    @Test fun staleAuthorizationCanBeRepairedWithoutTryingTheConnectionPort() {
        paired = true
        render(start = { TrialStage.ConnectionFailed })
        toggle().performClick()
        action(R.string.trial_check_pairing).assertExists()
        tap(R.string.trial_pair_again)
        tap(R.string.trial_split_pair)
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(1)
        toggle().assertIsOff()
        assertEquals(listOf(null), approvals.map { it.first })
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
        tap(R.string.trial_retry_enable)
        toggle().assertIsOn()
        assertEquals(listOf(null, null), approvals.map { it.first })
    }

    @Test fun noWifiExplainsWhenItIsRequiredAndReconnectsOnlyAfterATap() {
        wifi = false
        paired = true
        render()
        toggle().performClick()
        action(R.string.trial_wifi_needed).assertExists()
        action(R.string.trial_no_wifi).assertDoesNotExist()
        tap(R.string.trial_wifi_continue)
        action(R.string.trial_no_wifi).assertExists()
        assertTrue(approvals.isEmpty())
        tap(R.string.trial_wifi_settings)
        assertTrue(openedWifi)
        wifi = true
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
        tap(R.string.trial_wifi_continue)
        toggle().assertIsOn()
        action(R.string.trial_mute_hint).assertExists()
        assertEquals(listOf(null to installed), approvals)
        wifi = false
        tap(R.string.trial_done)
        toggle().assertIsOn()
    }

    @Test fun returningViaAPairingNotificationShowsTheNextStepWithoutStarting() {
        paired = true
        stage = TrialStage.Paired
        render()
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
        tap(R.string.trial_enable)
        toggle().assertIsOn()
        assertEquals(listOf(null to installed), approvals)
    }

    @Test fun anEmptyMeetingResultOffersPlaybackInsteadOfVoiceEnrollmentOrAnotherUpload() {
        val row = AudioConversation("room", 1000, 6000, listOf("part"), emptyList(), audioAvailable = true,
            hasUntranscribedClips = true, untranscribedClipIds = listOf("part"), untranscribedAudioAvailable = true,
            callWarning = CallAudioWarning.NoMicrophone, callWithoutText = true)
        var played: String? = null
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    strings = uiStrings()
                    UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                        MyVoiceOverview(emptyList(), false, null), modelsReady = true, busy = false, playingKey = null,
                        statuses = emptyMap(), statusMessage = null, onTogglePlay = { played = it },
                        onTranscribe = { fail() }, onRetry = { fail() }, onDelete = { fail() }, onDismiss = {})
                }
            }
        }
        compose.waitForIdle()
        action(R.string.call_no_local).assertExists()
        action(R.string.untranscribed_no_speech).assertExists()
        action(R.string.untranscribed_voice_sample).assertDoesNotExist()
        action(R.string.transcribe_this_clip).assertDoesNotExist()
        compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).performClick()
        assertEquals("room", played)
    }

    @Test fun expiredCodesOfferRetryWithoutClaimingAConnection() {
        render(request = { stage = TrialStage.EnterCode; true })
        toggle().performClick()
        tap(R.string.trial_pair_by_notice)
        compose.runOnIdle { stage = TrialStage.PairFailed }
        action(R.string.trial_pair_failed).assertExists()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        action(R.string.trial_split_pair).assertExists()
        dismiss()
        toggle().assertIsOff()
        assertTrue(approvals.isEmpty())
    }
}
