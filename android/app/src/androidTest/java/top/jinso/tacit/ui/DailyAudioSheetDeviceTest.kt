package top.jinso.tacit.ui

import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import java.time.LocalDate
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioCleanupProblem
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.UntranscribedInfo
import top.jinso.tacit.audio.UntranscribedInfo.State
import top.jinso.tacit.audio.conversationPlaybackKey
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

/** Only UI callbacks. No stored recordings, playback, microphone or transcription requests. */
class DailyAudioSheetDeviceTest {
    @get:Rule val compose = createComposeRule()
    private val date = LocalDate.of(2026, 4, 11)
    private val start = date.toEpochDay() * 86_400_000L + 15_000
    private val due = start + 7 * 86_400_000L + 1
    private lateinit var strings: UiStrings
    private lateinit var format: UiFormat
    private fun deleteQuestion(length: Long) =
        strings.text(R.string.delete_untranscribed_title, format.timeRangeLabel(start, start + length))
    private lateinit var expires: String
    private fun render(content: @Composable () -> Unit) {
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    strings = uiStrings()
                    format = uiFormat()
                    expires = strings.text(R.string.untranscribed_due, uiFormat().dateAndClock(due))
                    content()
                }
            }
        }
        compose.waitForIdle()
    }

    @Test fun twoQuietRepliesInOneMinutePlayAndTranscribeIndependently() {
        fun quiet(id: String, from: Long) = AudioConversation(
            id, from, from + 580, listOf(id), emptyList(),
            hasUntranscribedClips = true, untranscribedClipIds = listOf(id), untranscribedAudioAvailable = true,
            untranscribedInfo = UntranscribedInfo(from, 0, State.WAITING, hasQuietReplies = true),
        )
        val items = audioConversationRows(listOf(quiet("early", start), quiet("late", start + 3_000)), emptyMap())
        var playing by mutableStateOf<String?>(null)
        var request: AudioConversationRow? = null
        render {
            UntranscribedAudioSheet(
                items, MyVoiceOverview(emptyList(), false, null), true, false, playing, emptyMap(), null,
                onTogglePlay = { id -> playing = conversationPlaybackKey(id).takeUnless { it == playing } },
                onTranscribe = { request = it }, onRetry = { fail() }, onDelete = { fail() }, onDismiss = {},
            )
        }
        val time = format.clock(start + 3_000, seconds = true)
        val chosen = hasStateDescription(time)
        val play = chosen and hasContentDescription(strings.text(R.string.preview_play))
        val stop = chosen and hasContentDescription(strings.text(R.string.preview_stop))
        compose.onNodeWithText(time).assertIsDisplayed()
        compose.onAllNodesWithText(strings.text(R.string.duration_under_second)).onFirst().assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.untranscribed_quiet)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.untranscribed_voice_sample)).assertDoesNotExist()
        val bounds = compose.onNode(play).getUnclippedBoundsInRoot()
        val deleteBounds = compose.onAllNodesWithText(strings.text(R.string.delete)).onFirst()
            .getUnclippedBoundsInRoot()
        assertTrue("Separate playback from deletion", bounds.right + 48.dp <= deleteBounds.left)
        compose.onNode(play).assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp).performClick()
        assertEquals(conversationPlaybackKey("late"), playing)
        assertEquals(bounds, compose.onNode(stop).getUnclippedBoundsInRoot())
        compose.onNode(stop).performClick()
        assertNull(playing)
        assertNull(request)
        compose.onNode(chosen and hasText(strings.text(R.string.untranscribed_local))).performScrollTo().performClick()
        assertEquals(listOf("late"), request?.untranscribedClipIds)
        assertEquals("late", request?.conversationId)
    }

    @Test fun aKeptRecordingAfterItsDeadlineOffersPlaybackAndDeletionWithoutTranscriptionOrRetry() {
        val item = AudioConversation("interview", start, start + 2_000, listOf("block"), emptyList(),
            hasUntranscribedClips = true, untranscribedAudioAvailable = true, untranscribedClipIds = listOf("block"),
            untranscribedInfo = UntranscribedInfo(start, 0, State.PREVIEW_ONLY, kept = true, playbackOnly = true))
        var plays = 0
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(item), emptyMap()),
                MyVoiceOverview(emptyList(), false, null), true, false, null, emptyMap(), null,
                onTogglePlay = { plays++ }, onTranscribe = { fail() }, onRetry = { fail() },
                onDelete = { fail() }, onDismiss = {})
        }
        compose.onNodeWithText(strings.text(R.string.recording_retention_playback)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.transcribe_this_clip)).assertDoesNotExist()
        compose.onNodeWithText(strings.text(R.string.retry)).assertDoesNotExist()
        compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).performClick()
        assertEquals(1, plays)
        compose.onNodeWithText(strings.text(R.string.delete)).assertIsDisplayed().performClick()
        compose.onNodeWithText(deleteQuestion(2_000)).assertIsDisplayed()
    }

    @Test fun aDisabledAudioSourceKeepsPlaybackAndCannotQueueConsentOnReopening() {
        val row = AudioConversation("quiet", start, start + 450, listOf("quiet"), emptyList(),
            hasUntranscribedClips = true, untranscribedAudioAvailable = true, untranscribedClipIds = listOf("quiet"),
            untranscribedInfo = UntranscribedInfo(start, 0, State.WAITING, hasQuietReplies = true))
        var enabled by mutableStateOf(false)
        var plays = 0
        var requested = 0
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), false, null), true, false, null, emptyMap(), null,
                onTogglePlay = { plays++ }, onTranscribe = { requested++ }, onRetry = { fail() },
                onDelete = { fail() }, onDismiss = {}, recordingEnabled = enabled)
        }
        compose.onNodeWithText(strings.text(R.string.untranscribed_disabled)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.untranscribed_local)).assertDoesNotExist()
        compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).performClick()
        assertEquals(1, plays)
        compose.runOnIdle { enabled = true }
        compose.onNodeWithText(strings.text(R.string.untranscribed_disabled)).assertDoesNotExist()
        assertEquals(0, requested)
        compose.onNodeWithText(strings.text(R.string.untranscribed_local)).performClick()
        assertEquals(1, requested)
    }

    @Test fun quietReplyKeepsItsPlaybackWhenModelsAreMissingAndNamesTheTakeWhenDeleting() {
        val row = AudioConversation(
            "quiet", start, start + 300, listOf("quiet"), emptyList(),
            hasUntranscribedClips = true, untranscribedAudioAvailable = true, untranscribedClipIds = listOf("quiet"),
            untranscribedInfo = UntranscribedInfo(start, 0, State.WAITING, hasQuietReplies = true),
        )
        var played: String? = null
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), false, false, null, emptyMap(), null,
                onTogglePlay = { played = it }, onTranscribe = { fail() }, onRetry = { fail() },
                onDelete = { fail() }, onDismiss = {})
        }
        compose.onNodeWithText(strings.text(R.string.untranscribed_waiting_models)).assertIsDisplayed()
        compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).performClick()
        assertEquals("quiet", played)
        compose.onNodeWithText(strings.text(R.string.delete)).performScrollTo().performClick()
        compose.onNodeWithText(strings.text(R.string.delete_untranscribed_title,
            format.clock(start, seconds = true))).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.cancel)).performClick()
    }

    @Test fun viewOpensTheDayOfTheShortConversationAndManualConsentCoversOnlyTheListedAudio() {
        val row = AudioConversation("daily", start, start + 19_500, listOf("already-saved", "short"), emptyList(),
            hasUntranscribedClips = true, untranscribedClipIds = listOf("short"), untranscribedAudioAvailable = true,
            untranscribedInfo = UntranscribedInfo(start, 19_500, State.WAITING))
        var opened by mutableStateOf<LocalDate?>(null)
        var played: String? = null
        var requested: List<String>? = null
        var starts = 0
        render {
            if (opened == null) {
                ExpiringRecordingNotice(ExpiringRecording(start, due, date), true, false, { fail() }, { starts++ }) {
                    opened = it
                }
            } else {
                UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                    MyVoiceOverview(emptyList(), true, null), modelsReady = true, busy = false, playingKey = null,
                    statuses = emptyMap(), statusMessage = null, expiring = mapOf("daily" to due),
                    onTogglePlay = { played = it }, onTranscribe = { requested = it.untranscribedClipIds },
                    onRetry = { fail() }, onDelete = { fail() }, onDismiss = {})
            }
        }
        compose.onNodeWithText(strings.text(R.string.turn_on)).assertIsEnabled()
        compose.onNodeWithText(strings.text(R.string.untranscribed_view)).performClick()
        compose.waitForIdle()
        assertEquals(date, opened)
        assertEquals(0, starts)
        compose.onNodeWithText(expires).assertExists()
        compose.onNodeWithText(strings.text(R.string.untranscribed_voice_duration, 19L)).assertExists()
        compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).performClick()
        assertEquals("daily", played)
        assertNull(requested)
        compose.onNodeWithText(strings.text(R.string.transcribe_this_clip)).performClick()
        assertEquals(listOf("short"), requested)
    }

    @Test fun cleanupGuidanceLeavesRoomToScrollToAndPlayAnUnrelatedRecording() {
        val row = AudioConversation("unrelated", start, start + 20_000, listOf("short"), emptyList(),
            hasUntranscribedClips = true, untranscribedClipIds = listOf("short"), untranscribedAudioAvailable = true,
            untranscribedInfo = UntranscribedInfo(start, 20_000, State.WAITING))
        var played: String? = null
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), true, false, null, emptyMap(), null,
                onTogglePlay = { played = it }, onTranscribe = { fail() }, onRetry = { fail() },
                onDelete = { fail() }, onDismiss = {}, cleanup = AudioCleanupProblem.UNKNOWN_RANGE)
        }
        val play = hasContentDescription(strings.text(R.string.preview_play))
        // Run with enlarged system text as well. A zero-height list cannot advance its scroll position.
        compose.onNode(hasScrollToIndexAction()).assertIsDisplayed().assertHeightIsAtLeast(48.dp)
            .performScrollToNode(play)
        compose.onNode(play).assertIsDisplayed().performClick()
        compose.runOnIdle { assertEquals("unrelated", played) }
        compose.onNodeWithText(strings.text(R.string.delete)).assertDoesNotExist()
    }

    @Test fun anEarlierDeletionOffersRecoveryInsteadOfAnotherDestructiveConfirmation() {
        val row = AudioConversation("available", start, start + 20_000, listOf("free"), emptyList(),
            hasUntranscribedClips = true, untranscribedClipIds = listOf("free"), untranscribedAudioAvailable = true,
            untranscribedInfo = UntranscribedInfo(start, 0, State.WAITING))
        var pending by mutableStateOf(true)
        var plays = 0
        var reviews = 0
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), true, false, null, emptyMap(), null,
                onTogglePlay = { plays++ }, onTranscribe = {}, onRetry = {}, onDelete = { fail() }, onDismiss = {},
                reviewDeletion = if (pending) { { reviews++ } } else null)
        }
        val review = strings.text(R.string.finish_audio_delete_title)
        val delete = strings.text(R.string.delete)
        compose.onNodeWithText(delete).assertDoesNotExist()
        compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).performClick()
        compose.onNodeWithText(strings.text(R.string.transcribe_this_clip)).assertIsEnabled()
        compose.onNodeWithText(review).performClick()
        compose.runOnIdle {
            assertEquals(1, plays)
            assertEquals(1, reviews)
            pending = false
        }
        compose.onNodeWithText(review).assertDoesNotExist()
        compose.onNodeWithText(delete).assertIsEnabled()
    }

    @Test fun aGrowingConversationNeedsANewConfirmationBeforeMoreAudioCanBeDeleted() =
        changeDuringConfirmation(reduceMotion = false)

    @Test fun reducedMotionAlsoInvalidatesTheOriginalDeleteAction() =
        changeDuringConfirmation(reduceMotion = true)

    private fun changeDuringConfirmation(reduceMotion: Boolean) {
        var ids by mutableStateOf(listOf("first"))
        var deleted: List<String>? = null
        render {
            val row = AudioConversation("scene", start, start + 20_000, ids, emptyList(),
                hasUntranscribedClips = true, untranscribedClipIds = ids, untranscribedAudioAvailable = true,
                untranscribedInfo = UntranscribedInfo(start, 20_000, State.WAITING))
            CompositionLocalProvider(LocalReduceMotion provides reduceMotion) {
                UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                    MyVoiceOverview(emptyList(), true, null), true, false, null, emptyMap(), null,
                    onTogglePlay = {}, onTranscribe = {}, onRetry = {},
                    onDelete = { deleted = it.untranscribedClipIds }, onDismiss = {})
            }
        }
        val delete = strings.text(R.string.delete)
        val question = deleteQuestion(20_000)
        compose.onNodeWithText(delete).performClick()
        compose.onNodeWithText(question).assertIsDisplayed()
        compose.runOnIdle { ids = listOf("first", "second") }
        compose.onNodeWithText(question).assertDoesNotExist()
        compose.onNodeWithText(strings.text(R.string.untranscribed_changed)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.delete_changed_check)).assertIsDisplayed()
        compose.runOnIdle { ids = listOf("first") }
        compose.onNodeWithText(question).assertDoesNotExist()
        compose.runOnIdle { ids = listOf("first", "second") }
        compose.onNodeWithText(strings.text(R.string.delete_changed_back)).performClick()
        assertNull(deleted)
        compose.onNodeWithText(delete).performClick()
        compose.onNodeWithText(question).assertIsDisplayed()
        compose.onNode(hasText(delete) and hasAnyAncestor(hasAnyDescendant(hasText(question)))).performClick()
        assertEquals(ids, deleted)
    }

    @Test fun aLongerRecordingWithinTheSameMinuteShowsTheNewLengthOnReturn() {
        var end by mutableLongStateOf(start + 17_000)
        val row = AudioConversation("growing", start, start + 78_000, listOf("saved", "tail"), listOf("written"),
            hasUntranscribedClips = true, untranscribedClipIds = listOf("tail"), untranscribedAudioAvailable = true,
            untranscribedStart = start, untranscribedInfo = UntranscribedInfo(start, 0, State.WAITING))
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(row.copy(untranscribedEnd = end)), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), true, false, null, emptyMap(), null,
                onTogglePlay = {}, onTranscribe = {}, onRetry = {}, onDelete = { fail() }, onDismiss = {})
        }
        fun length(seconds: Int) = strings.quantity(R.plurals.sample_seconds, seconds, countLabel(seconds))
        compose.onNodeWithText(length(17)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.delete)).performClick()
        compose.onNodeWithText(deleteQuestion(17_000)).assertIsDisplayed()
        compose.runOnIdle { end = start + 37_000 }
        compose.onNodeWithText(strings.text(R.string.delete_changed_duration, length(17), length(37))).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.delete_changed_back)).performClick()
        compose.onNodeWithText(length(17)).assertDoesNotExist()
        compose.onNodeWithText(length(37)).assertIsDisplayed()
    }

    @Test fun unknownRangeDismissesAnOpenDeletionButAllowsPlaybackAndTranscription() {
        val row = AudioConversation("unrelated", start, start + 20_000, listOf("short"), emptyList(),
            hasUntranscribedClips = true, untranscribedClipIds = listOf("short"), untranscribedAudioAvailable = true,
            untranscribedInfo = UntranscribedInfo(start, 20_000, State.WAITING))
        var cleanup by mutableStateOf<AudioCleanupProblem?>(null)
        var details = 0
        var plays = 0
        var transcriptions = 0
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), true, false, null, emptyMap(), null,
                onTogglePlay = { plays++ }, onTranscribe = { transcriptions++ }, onRetry = { fail() },
                onDelete = { fail() }, onDismiss = {}, cleanup = cleanup, onShowCleanup = { details++ })
        }
        val delete = strings.text(R.string.delete)
        val confirm = deleteQuestion(20_000)
        compose.onNodeWithText(delete).performClick()
        compose.onNodeWithText(confirm).assertIsDisplayed()
        compose.runOnIdle { cleanup = AudioCleanupProblem.UNKNOWN_RANGE }
        compose.onNodeWithText(confirm).assertDoesNotExist()
        compose.onNodeWithText(strings.text(R.string.untranscribed_cleanup_delete_blocked)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.activity_delete_details)).performClick()
        assertEquals(1, details)
        compose.onNodeWithText(delete).assertDoesNotExist()
        compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).performClick()
        compose.onNodeWithText(strings.text(R.string.transcribe_this_clip)).performClick()
        assertEquals(1, plays)
        assertEquals(1, transcriptions)
        compose.runOnIdle { cleanup = null }
        compose.onNodeWithText(strings.text(R.string.untranscribed_cleanup_delete_blocked)).assertDoesNotExist()
        compose.onNodeWithText(strings.text(R.string.activity_delete_details)).assertDoesNotExist()
        compose.onNodeWithText(delete).assertIsEnabled()
        compose.onNodeWithText(confirm).assertDoesNotExist()
    }

    @Test fun failedCleanupOnAnOpenSheetStillAllowsStopButNoNewPlaybackTranscriptionOrDeletion() {
        val row = AudioConversation("cached", start, start + 12_000, listOf("short"), emptyList(),
            hasUntranscribedClips = true, untranscribedClipIds = listOf("short"), untranscribedAudioAvailable = true,
            untranscribedInfo = UntranscribedInfo(start, 12_000, State.WAITING))
        var cleanup by mutableStateOf<AudioCleanupProblem?>(null)
        var playing by mutableStateOf<String?>(null)
        var busy by mutableStateOf(false)
        var details = 0
        var transcriptions = 0
        render {
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), true, busy, playing, emptyMap(),
                statusMessage = strings.text(R.string.preview_unavailable).takeIf { cleanup != null },
                onTogglePlay = { id -> playing = if (playing == null) conversationPlaybackKey(id) else null },
                onTranscribe = { transcriptions++ }, onRetry = { fail() }, onDelete = { fail() }, onDismiss = {},
                expiring = mapOf(row.id to due), cleanup = cleanup, onShowCleanup = { details++ })
        }
        fun text(id: Int) = compose.onNodeWithText(strings.text(id))
        val play = compose.onNodeWithContentDescription(strings.text(R.string.preview_play))
        val stop = compose.onNodeWithContentDescription(strings.text(R.string.preview_stop))
        play.performClick()
        stop.assertIsEnabled()
        text(R.string.delete).performClick()
        compose.onNodeWithText(deleteQuestion(12_000)).assertIsDisplayed()
        compose.runOnIdle { cleanup = AudioCleanupProblem.RETRY; busy = true }
        compose.onNodeWithText(deleteQuestion(12_000)).assertDoesNotExist()
        text(R.string.untranscribed_cleanup_blocked).assertIsDisplayed()
        text(R.string.audio_cleanup_wait).assertDoesNotExist()
        text(R.string.preview_unavailable).assertDoesNotExist()
        compose.onNodeWithText(expires).assertExists()
        stop.assertIsEnabled().performClick()
        compose.runOnIdle { assertNull(playing); busy = false }
        stop.assertDoesNotExist()
        play.assertDoesNotExist()
        text(R.string.transcribe_this_clip).assertDoesNotExist()
        text(R.string.untranscribed_expired).assertDoesNotExist()
        text(R.string.delete).assertDoesNotExist()
        text(R.string.activity_delete_details).performClick()
        assertEquals(1, details)
        compose.runOnIdle { cleanup = null }
        text(R.string.untranscribed_cleanup_blocked).assertDoesNotExist()
        compose.onNodeWithText(deleteQuestion(12_000)).assertDoesNotExist()
        play.assertIsEnabled()
        text(R.string.transcribe_this_clip).performClick()
        assertEquals(1, transcriptions)
        text(R.string.delete).performClick()
        compose.onNodeWithText(deleteQuestion(12_000)).assertIsDisplayed()
    }

    @Test fun cleanupChangesGateBothRetryPathsIncludingFailedAudioWithoutAPlayableSample() {
        var cleanup by mutableStateOf<AudioCleanupProblem?>(AudioCleanupProblem.RETRY)
        var state by mutableStateOf(State.FAILED)
        val requests = mutableListOf<String>()
        render {
            val row = AudioConversation("daily", start, start + 19_000, listOf("speech"), emptyList(),
                hasUntranscribedClips = true, untranscribedClipIds = listOf("speech"),
                untranscribedAudioAvailable = state == State.NO_WORDS, transcribePending = state == State.FAILED,
                untranscribedInfo = UntranscribedInfo(start, 19_000, state))
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), true, false, null, emptyMap(), null,
                onTogglePlay = { fail() }, onTranscribe = { requests += "manual" }, onRetry = { requests += "failed" },
                onDelete = { fail() }, onDismiss = {}, cleanup = cleanup, onShowCleanup = { fail() })
        }
        fun text(id: Int) = compose.onNodeWithText(strings.text(id))
        for (kind in listOf(State.FAILED, State.NO_WORDS)) {
            compose.runOnIdle { state = kind; cleanup = AudioCleanupProblem.RETRY }
            text(R.string.untranscribed_cleanup_blocked).assertIsDisplayed()
            text(R.string.untranscribed_cleanup_delete_blocked).assertDoesNotExist()
            text(R.string.untranscribed_transcribe_failed).assertDoesNotExist()
            text(R.string.retry).assertDoesNotExist()
            text(R.string.delete).assertDoesNotExist()
            compose.runOnIdle { cleanup = AudioCleanupProblem.UNKNOWN_RANGE }
            text(R.string.untranscribed_cleanup_blocked).assertDoesNotExist()
            text(R.string.untranscribed_cleanup_delete_blocked).assertIsDisplayed()
            text(R.string.delete).assertDoesNotExist()
            if (kind == State.FAILED) {
                compose.onNodeWithContentDescription(strings.text(R.string.preview_play)).assertDoesNotExist()
                text(R.string.untranscribed_transcribe_failed).assertExists()
            } else text(R.string.untranscribed_no_speech).assertExists()
            text(R.string.retry).performClick()
        }
        assertEquals(listOf("failed", "manual"), requests)
        compose.runOnIdle { cleanup = null }
        text(R.string.retry).assertIsEnabled()
        text(R.string.delete).assertIsEnabled()
    }

    @Test fun emptyDailyResultRequiresAPositiveActionAndAnOngoingRetryCannotBeSubmittedAgain() {
        var state by mutableStateOf(State.NO_WORDS)
        var requests = 0
        render {
            val row = AudioConversation("daily", start, start + 23_000, listOf("voice"), emptyList(),
                hasUntranscribedClips = true, untranscribedClipIds = listOf("voice"), untranscribedAudioAvailable = true,
                untranscribedInfo = UntranscribedInfo(start, 23_000, state), transcribePending = state != State.NO_WORDS)
            UntranscribedAudioSheet(audioConversationRows(listOf(row), emptyMap()),
                MyVoiceOverview(emptyList(), true, null), true, false, null, emptyMap(), null,
                onTogglePlay = { fail() }, onTranscribe = { requests++; state = State.TRANSCRIBING },
                onRetry = { fail() }, onDelete = { fail() }, onDismiss = {})
        }
        compose.onNodeWithText(strings.text(R.string.untranscribed_no_speech)).assertExists()
        compose.onNodeWithText(strings.text(R.string.transcribe_this_clip)).assertDoesNotExist()
        assertEquals(0, requests)
        compose.onNodeWithText(strings.text(R.string.retry)).performClick()
        compose.onNodeWithText(strings.text(R.string.untranscribed_transcribing)).assertExists()
        compose.onNodeWithText(strings.text(R.string.retry)).assertDoesNotExist()
        assertEquals(1, requests)
    }

    @Test fun unanalyzedAudioOpensSpeechSetupOrRetentionWithoutInventingAConversation() {
        var ready by mutableStateOf(false)
        val routes = mutableListOf<String>()
        render {
            ExpiringRecordingNotice(ExpiringRecording(start, due, null), ready, false, { routes += it }) { fail() }
        }
        compose.onNodeWithText(strings.text(R.string.untranscribed_check)).performClick()
        compose.runOnIdle { ready = true }
        compose.onNodeWithText(strings.text(R.string.untranscribed_retention)).performClick()
        assertEquals(listOf(SettingsRoutes.SPEECH, SettingsRoutes.RETENTION), routes)
    }
}
