package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.AudioSpeaker
import top.jinso.tacit.audio.AudioState
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

/** Synthetic permission result, sample and audio index. Never start capture, access a vault or open system settings. */
class FirstRecordingTest {
    @get:Rule val compose = createComposeRule()

    @Test fun grantedMicrophoneToFirstTranscriptWithNotificationsDeclined() {
        val sentence = "蓝色导览册改到周一交付。"
        val followUp = "我会去北门取。"
        val record = HistoryRecord("r1", "android.audio", "对话", "我：$sentence\n对方 1：$followUp",
            1000L, 61_000L, null, "normal", null, 0)
        val scene = AudioConversation("first", 1000, 61_000, listOf("clip"), emptyList(), audioAvailable = true,
            hasUntranscribedClips = true, untranscribedAudioAvailable = true, untranscribedClipIds = listOf("clip"))
        val candidate = AudioSpeaker("voice", false, false, 5, 46.0, true)
        var granted by mutableStateOf(false)
        var sample by mutableStateOf<AudioSpeaker?>(null)
        var played by mutableStateOf(false)
        var ready by mutableStateOf(false)
        var opened by mutableStateOf<List<HistoryRecord>>(emptyList())
        lateinit var labels: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    labels = uiStrings()
                    val state = AudioState(recording = granted, modelsReady = true, message = null)
                    val notice = recordingNotice(state, granted, granted, true, false, labels, backgroundLimited = true)
                    val voice = myVoiceOverview(listOfNotNull(sample), false)
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        when {
                            opened.isNotEmpty() -> {
                                val transcript = ConversationTranscript(opened.single(), opened.single())
                                for (index in transcript.lines.indices) {
                                    ConversationOriginalLine(originalSourceText(transcript.displayLine(index), uiFormat().lang, labels, null, uiFormat()))
                                }
                            }
                            notice is RecordingNotice.Problem && notice.start ->
                                RecordingStartAction(notice, state, true, onClick = { granted = true })
                            sample == null -> Text(labels.text(firstRecordingHint(state, voice, notice)))
                            voice.candidate != null -> VoiceConfirmationCard(4, true, played,
                                play = { played = true }, mark = { sample = candidate.copy(isMe = true) },
                                ignore = { error("Unexpected dismissal") })
                            else -> {
                                val row = if (ready) phoneConversationRows(listOf(scene.copy(recordIds = listOf(record.id),
                                    hasUntranscribedClips = false)), mapOf(record.id to record)).single()
                                else phoneConversationRows(listOf(scene), emptyMap()).single()
                                if (row.hasUntranscribedClips) UntranscribedAction(1, false, Modifier) {}
                                else RecordedConversation(row, null, { opened = it }, Modifier, false, true, null,
                                    null, LocalActivityMenuActions({ _, _ -> error("Edit") }, { error("Delete") }))
                            }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        val waiting = labels.quantity(R.plurals.audio_without_voice, 1, countLabel(1))
        compose.onNodeWithText(labels.text(R.string.recording_consent)).assertIsDisplayed()
        compose.onNodeWithText(labels.text(R.string.turn_on)).performScrollTo().performClick()
        compose.onNodeWithText(labels.text(R.string.first_recording_unknown)).assertIsDisplayed()
        compose.runOnIdle { sample = candidate }
        compose.onNodeWithContentDescription(labels.text(R.string.preview_play)).performScrollTo().performClick()
        compose.onNodeWithText(labels.text(R.string.voice_yes)).performScrollTo().performClick()
        assertTrue(played)
        compose.onNodeWithText(waiting).assertIsDisplayed().assertHasClickAction()
        compose.onNodeWithText(sentence).assertDoesNotExist()
        compose.runOnIdle { ready = true }
        compose.onNodeWithText(waiting).assertDoesNotExist()
        compose.onNodeWithText(followUp, substring = true).assertDoesNotExist()
        compose.onNodeWithText(sentence).performScrollTo().performClick()
        compose.onNodeWithText(followUp, substring = true).assertIsDisplayed()
        assertEquals(listOf(record), opened)
    }
}
