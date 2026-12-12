package top.jinso.tacit.ui

import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.AnnotatedString
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.core.SpeakerChoice
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent

class SpeakerPickerTest {
    @get:Rule val compose = createComposeRule()

    @Test fun longPressOffersTheSpeakersAndTheWayBackAndShowsTheOriginalSpeaker() {
        val pick = SpeakerPick("root", TranscriptLineCorrection("v1", 1, "红色纸鸢", "我"),
            listOf(SpeakerChoice("对方 2", "小海")), SpeakerChoice("对方 1", null))
        var open by mutableStateOf<SpeakerPick?>(null)
        var picked: String? = null
        lateinit var change: String
        lateinit var restore: String
        lateinit var corrected: String
        lateinit var before: String
        lateinit var close: String
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    val strings = uiStrings()
                    change = strings.text(R.string.conversation_change_speaker)
                    restore = strings.text(R.string.conversation_restore_speaker, "对方 1")
                    corrected = strings.text(R.string.conversation_line_corrected)
                    before = strings.text(R.string.conversation_speaker_before)
                    close = strings.text(R.string.close)
                    ConversationOriginalLine(AnnotatedString("我：红色纸鸢"), speakerBefore = "对方 1",
                        onEdit = {}, onSpeaker = { open = pick })
                    open?.let {
                        SpeakerPicker(it, busy = false, title = { choice -> choice.name ?: choice.speaker },
                            onPick = { speaker -> picked = speaker; open = null }, onDismiss = { open = null })
                    }
                }
            }
        }
        compose.onNodeWithText(corrected).performClick()
        compose.onNodeWithText(before).assertIsDisplayed()
        compose.onNodeWithText("对方 1").assertIsDisplayed()
        compose.onNodeWithText(close).performClick()

        compose.onNodeWithText("我：红色纸鸢").performTouchInput { longClick() }
        compose.onNodeWithText(change).performClick()
        compose.onNodeWithText("小海").assertIsDisplayed()
        compose.onNodeWithText(restore).assertIsDisplayed().performClick()
        compose.waitForIdle()
        assertEquals("对方 1", picked)
    }

}
