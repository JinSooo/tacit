package top.jinso.tacit.ui

import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import top.jinso.tacit.R
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.AudioSpeaker
import top.jinso.tacit.audio.AudioState
import top.jinso.tacit.audio.AudioSaveGap
import top.jinso.tacit.audio.SpeechModelTarget
import top.jinso.tacit.audio.SpeechPreparationPhase
import top.jinso.tacit.audio.SpeechPreparationState
import top.jinso.tacit.sources.Sources

class RecordingNoticeTest {
    private val strings = TestStrings(AppLang.ZH)
    @Test fun aRequestedStartCannotOfferAnotherStartBeforeTheMicrophoneIsFree() {
        val waiting = AudioState(false, false, R.string.recording_waiting_for_microphone, starting = true)
        for (saved in listOf(true, false)) {
            assertEquals(RecordingNotice.Problem(strings.text(R.string.recording_waiting_for_microphone)),
                recordingNotice(waiting, saved, true, false, false, strings))
            assertEquals(RecordingNotice.Problem(strings.text(R.string.microphone_ungranted), Sources.AUDIO),
                recordingNotice(waiting, saved, false, false, false, strings))
        }
    }

    @Test fun aStoragePauseShowsBeforeModelSetupAndReturnsToTheExistingGapNotice() {
        val missing = listOf(AudioSaveGap(60_000, 90_000))
        val paused = AudioState(true, false, R.string.recording_storage_paused, missing)
        assertEquals(RecordingNotice.Problem("正在保存已有录音，录音已暂停"),
            recordingNotice(paused, true, true, false, false, strings))
        assertEquals(RecordingNotice.Unsaved(missing),
            recordingNotice(paused.copy(message = null), true, true, false, false, strings))
    }

    @Test fun aRecoveredOrStoppedRecorderStillShowsExactlyHowMuchAudioWasLost() {
        val missing = listOf(AudioSaveGap(60_000, 90_000), AudioSaveGap(120_000, 127_000))
        for (running in listOf(true, false)) {
            val state = AudioState(running, true, null, missing)
            val notice = recordingNotice(state, running, true, false, false, strings)
            assertEquals(RecordingNotice.Unsaved(missing), notice)
        }
        val label = UiFormat(strings, AppLang.ZH, true, java.time.ZoneOffset.UTC).missingRecording(missing)
        assertTrue(label, label.contains("00:01:00") && label.contains("00:02:07") && label.contains("37 秒"))
    }
    @Test fun aStopThatCouldNotBeSavedShowsTheRestartRisk() {
        val state = AudioState(false, false, null, stopWarning = R.string.recording_stop_unconfirmed)
        val zh = "录音已停止，关闭状态未能保存，重启后可能恢复录音。"
        val en = "Recording stopped. The setting could not be saved. Recording may resume after a restart."
        assertEquals(RecordingNotice.Problem(zh, start = true),
            recordingNotice(state, false, true, false, false, strings))
        assertEquals(RecordingNotice.Problem(en, route = Sources.AUDIO),
            recordingNotice(state, false, false, false, false, TestStrings(AppLang.EN), microphoneKnown = true))
    }

    @Test fun microphoneDenialKeepsOneRecoveryActionUntilAccessIsRestored() {
        val off = AudioState(recording = false, modelsReady = false, message = null)
        fun notice(granted: Boolean, known: Boolean, blocked: Boolean) = recordingNotice(
            off, false, granted, notificationsBlocked = true, macRemoved = false, strings = strings,
            microphoneKnown = known, microphoneBlocked = blocked,
        )
        val start = RecordingNotice.Problem("录音没有开启", start = true)
        assertEquals(start, notice(false, false, false))
        assertEquals(RecordingNotice.Microphone(false), notice(false, true, false))
        assertEquals(RecordingNotice.Microphone(true), notice(false, true, true))
        assertEquals(start, notice(true, true, true))
    }

    @Test fun connectionPageUsesThePairedComputerNameInBothLanguages() {
        for ((language, unpaired) in listOf(AppLang.ZH to "连接电脑", AppLang.EN to "Connect to a computer")) {
            val labels = TestStrings(language)
            assertEquals(unpaired, SettingsRoutes.title(SettingsRoutes.MAC, labels))
            assertEquals("Studio PC", SettingsRoutes.title(SettingsRoutes.MAC, labels, "Studio PC"))
        }
    }

    @Test fun mailboxShowsWhatThePhoneKnowsBeforeAndAfterPairing() {
        assertEquals(R.string.relay_after_pairing, mailboxStatusLabel(false, configured = true, needsRefresh = true))
        assertEquals(R.string.relay_status_off, mailboxStatusLabel(true, configured = false, needsRefresh = false))
        assertEquals(R.string.relay_status_enabled, mailboxStatusLabel(true, configured = true, needsRefresh = false))
        assertEquals(R.string.relay_status_disabled, mailboxStatusLabel(true, configured = true, needsRefresh = true))
    }

    @Test fun onlyTheHighestPriorityProblemIsShown() {
        val failure = "暂时无法开启录音，请稍后重试"
        val pause = "手机正在外放声音，暂不录音"
        val pending = AudioState(recording = false, modelsReady = false, message = R.string.recording_start_failed)
        fun notice(state: AudioState, wanted: Boolean = true, microphone: Boolean = true, notifications: Boolean = true) =
            recordingNotice(state, wanted, microphone, notificationsBlocked = notifications, macRemoved = true, strings = strings, backgroundLimited = true)

        assertEquals(Sources.AUDIO, (notice(pending, microphone = false) as RecordingNotice.Problem).route)
        assertEquals(RecordingNotice.Problem("录音没有开启", start = true), notice(pending.copy(message = null), wanted = false))
        assertEquals(RecordingNotice.Problem(failure, start = true), notice(pending))
        assertEquals(RecordingNotice.Problem(failure, start = true), notice(pending, wanted = false))

        val paused = pending.copy(recording = true, message = R.string.recording_speaker_playing)
        assertEquals(RecordingNotice.Models.DOWNLOAD, notice(paused))
        assertEquals(RecordingNotice.Problem(pause), notice(paused.copy(modelsReady = true)))

        val recording = paused.copy(modelsReady = true, message = null)
        assertTrue((notice(recording) as RecordingNotice.Problem).openNotifications)
        assertEquals(
            RecordingNotice.Problem("此手机已断开同步", SettingsRoutes.MAC),
            notice(recording, notifications = false),
        )
    }

    @Test fun backgroundRestrictionOnlyAppearsForEnabledRecordingWithModelsReady() {
        val state = AudioState(recording = true, modelsReady = true, message = null)
        fun notice(state: AudioState, wanted: Boolean) =
            recordingNotice(state, wanted, true, false, false, strings, backgroundLimited = true)

        assertEquals(SettingsRoutes.BACKGROUND, (notice(state, true) as RecordingNotice.Problem).route)
        assertEquals(RecordingNotice.Models.DOWNLOAD, notice(state.copy(modelsReady = false), true))
        assertTrue((notice(state.copy(recording = false), false) as RecordingNotice.Problem).start)
    }

    @Test fun optionalDownloadsCannotReplaceTheMissingBaseModelNotice() {
        val audio = AudioState(recording = true, modelsReady = false, message = null)
        for (target in listOf(SpeechModelTarget.Acceleration, SpeechModelTarget.Precise,
            SpeechModelTarget.Recording(setOf("example-session")))) {
            for (phase in listOf(SpeechPreparationPhase.DOWNLOADING, SpeechPreparationPhase.ERROR)) {
                assertEquals(RecordingNotice.Models.DOWNLOAD, recordingNotice(audio, true, true, false, false,
                    strings, preparation = SpeechPreparationState(phase, target = target)))
            }
        }
    }

    @Test fun microphoneAndRecordingOffTakePriorityOverModelDownloadProgressAndFailure() {
        val state = AudioState(recording = true, modelsReady = false, message = null)
        val modelNotices = mapOf(
            SpeechPreparationPhase.IDLE to RecordingNotice.Models.DOWNLOAD,
            SpeechPreparationPhase.DOWNLOADING to RecordingNotice.Models.PREPARING,
            SpeechPreparationPhase.VALIDATING to RecordingNotice.Models.PREPARING,
            SpeechPreparationPhase.IMPORTING to RecordingNotice.Models.PREPARING,
            SpeechPreparationPhase.CANCELLED to RecordingNotice.Models.DOWNLOAD,
            SpeechPreparationPhase.ERROR to RecordingNotice.Models.RETRY,
        )
        modelNotices.forEach { (phase, modelNotice) ->
            val preparation = SpeechPreparationState(phase)
            fun notice(audio: AudioState = state, wanted: Boolean = true, microphone: Boolean = true) =
                recordingNotice(audio, wanted, microphone, false, false, strings,
                    preparation = preparation, waitingForVoice = true)

            assertEquals(modelNotice, notice())
            assertEquals(RecordingNotice.VoiceWaiting, notice(state.copy(modelsReady = true)))
            assertEquals(Sources.AUDIO, (notice(microphone = false) as RecordingNotice.Problem).route)
            assertTrue((notice(state.copy(recording = false), wanted = false) as RecordingNotice.Problem).start)
        }
    }

    @Test fun voiceWaitingRequiresReadyModelsAndRecordedSpeechWithoutConfirmationOrCandidate() {
        val unconfirmed = myVoiceOverview(emptyList(), hasLocalVoice = false)
        val candidate = AudioSpeaker("voice-1", false, false, 4, 45.0, sampleAvailable = true)
        assertTrue(voiceConfirmationWaiting(true, true, unconfirmed))
        assertFalse(voiceConfirmationWaiting(false, true, unconfirmed))
        assertFalse(voiceConfirmationWaiting(true, false, unconfirmed))
        assertFalse(voiceConfirmationWaiting(true, true, myVoiceOverview(emptyList(), hasLocalVoice = true)))
        assertFalse(voiceConfirmationWaiting(true, true, myVoiceOverview(listOf(candidate), hasLocalVoice = false)))
        assertFalse(voiceConfirmationWaiting(true, true,
            myVoiceOverview(listOf(candidate.copy(isMe = true, sampleAvailable = false)), hasLocalVoice = false)))
    }

    @Test fun anActionableRecordingProblemStillTakesPriorityOverVoiceWaiting() {
        val waiting = AudioState(recording = true, modelsReady = true, message = null)
        assertEquals(
            RecordingNotice.VoiceWaiting,
            recordingNotice(waiting, true, true, false, false, strings, waitingForVoice = true),
        )
        assertTrue((recordingNotice(waiting, true, true, true, false, strings,
            waitingForVoice = true) as RecordingNotice.Problem).openNotifications)
    }

    @Test fun downloadSizeIsShownInTheHomeActionInBothLanguages() {
        val english = TestStrings(AppLang.EN)
        assertEquals("Download (about 280 MB)", english.text(R.string.models_download_with_size, english.speechModelSize()))
        assertEquals("下载（约 280 MB）", strings.text(R.string.models_download_with_size, strings.speechModelSize()))
    }

    @Test fun normalRecordingAndAutomaticStartStayQuietWithoutARemovedMac() {
        val state = AudioState(recording = true, modelsReady = true, message = null)
        assertNull(recordingNotice(state, true, true, false, false, strings))
        assertNull(recordingNotice(state.copy(recording = false), true, true, false, false, strings))
    }

    @Test fun firstRecordingKeepsFailuresAheadOfVoiceGuidanceAndShowsHowToGetText() {
        val ready = AudioState(true, true, null)
        val start = myVoiceOverview(emptyList(), false)
        val waiting = myVoiceOverview(listOf(AudioSpeaker("sample", false, false, 3, 46.0, true)), false)
        val known = myVoiceOverview(emptyList(), true)
        assertEquals(R.string.timeline_empty, firstRecordingHint(ready, start, RecordingNotice.Microphone(false)))
        assertEquals(R.string.timeline_empty, firstRecordingHint(ready.copy(recording = false), start, null))
        for (blocked in listOf(false, true)) {
            val notice = recordingNotice(ready, true, true, blocked, false, strings, backgroundLimited = true)
            assertNotNull(notice)
            assertEquals(R.string.first_recording_unknown, firstRecordingHint(ready, start, notice))
        }
        assertEquals(R.string.first_recording_known, firstRecordingHint(ready, known, null))
        assertEquals(R.string.timeline_empty, firstRecordingHint(ready, waiting, null))
        assertEquals(R.string.untranscribed_waiting_models, untranscribedReason(false, known))
        assertEquals(R.string.untranscribed_voice_sample, untranscribedReason(true, start))
        assertEquals(R.string.untranscribed_confirm, untranscribedReason(true, waiting))
        assertEquals(R.string.untranscribed_presence, untranscribedReason(true, known))
    }
}
