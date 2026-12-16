package top.jinso.tacit.ui

import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import java.time.LocalDate
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.UntranscribedInfo
import top.jinso.tacit.audio.UntranscribedInfo.State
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
    private lateinit var expires: String
    private fun render(content: @Composable () -> Unit) {
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    strings = uiStrings()
                    expires = strings.text(R.string.untranscribed_due, uiFormat().dateAndClock(due))
                    content()
                }
            }
        }
        compose.waitForIdle()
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
