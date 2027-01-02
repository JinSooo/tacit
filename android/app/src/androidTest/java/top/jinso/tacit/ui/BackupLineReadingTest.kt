package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.backup.*
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.TranscriptTurn
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

/** Synthetic content only. No connected account, network or audio permission. */
class BackupLineReadingTest {
    @get:Rule val compose = createComposeRule()
    private val point = PhonePoint("point", 10, 1, PhoneScope.All)
    private lateinit var strings: UiStrings
    private fun label(id: Int) = compose.onNodeWithText(strings.text(id))
    private fun render(content: @Composable () -> Unit) {
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) {
                    Column(Modifier.safeDrawingPadding()) { content() }
                }
            }
        }
        compose.waitForIdle()
    }

    @Test fun verificationDescribesThePlaceReadAndDoesNotImplyRedundancy() {
        var file by mutableStateOf(true)
        var result by mutableStateOf(PhoneInspection(point, 4, emptyList()))
        lateinit var at: String
        render {
            val format = uiFormat()
            at = format.dateAndClock(result.checkedAt, format.inAnotherYear(result.checkedAt))
            VerifiedPhoneContents(result, file)
        }
        fun notice(id: Int) = compose.onNodeWithText(strings.text(id, at))
        notice(R.string.checked_recording_file).assertIsDisplayed()
        notice(R.string.checked_recording_cloud).assertDoesNotExist()
        compose.runOnIdle { file = false }
        notice(R.string.checked_recording_file).assertDoesNotExist()
        notice(R.string.checked_recording_cloud).assertIsDisplayed()
        compose.runOnIdle { result = PhoneInspection(point.copy(clips = 0), 4, emptyList()) }
        notice(R.string.checked_recording_cloud).assertDoesNotExist()
    }

    @Test fun aCancelledOrWithdrawnLineAlwaysLeavesReadableText() {
        val line = TranscriptLine("剪辑师", "片尾留两秒再淡出。")
        val remote = PhoneLine("catalog", "epoch", point, "revision", 0,
            TranscriptAudio("r1", "clip", 1, 215, 1376), PhoneLineBlock("clip", 0, 1000, 16000, "b"), null)
        var fetching by mutableStateOf<String?>(null)
        var failure by mutableStateOf<Pair<String, Int>?>(null)
        var backup by mutableStateOf(mapOf(0 to remote))
        var calls = 0
        render {
            val player = TranscriptPlayer(null, 11, { error("no local audio") }, {}, fetching = fetching,
                problem = failure, toggleBackup = { target ->
                    assertEquals(remote, target)
                    calls++
                    failure = null
                    fetching = if (fetching == null) target.key else null
                })
            TranscriptTurnReading(TranscriptTurn(line, listOf(0)), listOf(line), emptyMap(),
                player, { "00:05" }, backup = backup)
        }
        label(R.string.backup_line_listen).assertIsDisplayed().performClick()
        label(R.string.backup_line_cancel).assertIsDisplayed().performClick()
        label(R.string.backup_line_listen).assertIsDisplayed()
        compose.runOnIdle { failure = remote.key to R.string.backup_line_offline }
        label(R.string.backup_line_offline).assertIsDisplayed()
        label(R.string.backup_line_retry).performClick()
        label(R.string.backup_line_cancel).assertIsDisplayed()
        label(R.string.backup_line_offline).assertDoesNotExist()
        compose.runOnIdle { backup = emptyMap() }
        label(R.string.backup_line_cancel).assertDoesNotExist()
        label(R.string.backup_line_listen).assertDoesNotExist()
        compose.onNodeWithText(line.text).assertIsDisplayed().assertHasNoClickAction()
        compose.runOnIdle { assertEquals(3, calls) }
    }
}
