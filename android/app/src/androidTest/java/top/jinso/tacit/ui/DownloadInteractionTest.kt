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
import top.jinso.tacit.R
import top.jinso.tacit.audio.SpeechModelTarget
import top.jinso.tacit.audio.SpeechPreparationPhase
import top.jinso.tacit.audio.SpeechPreparationState
import top.jinso.tacit.data.AppUpdate
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.data.UpdateCheck.Install
import top.jinso.tacit.i18n.UiMessage
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.GroupCard

class DownloadInteractionTest {
    @get:Rule val compose = createComposeRule()
    private lateinit var labels: UiStrings
    private fun label(id: Int) = labels.text(id)

    private val precise = SpeechPreparationState(
        SpeechPreparationPhase.DOWNLOADING, receivedBytes = 169_200_000, totalBytes = 1_880_000_000,
        message = UiMessage(R.string.asr_downloading), target = SpeechModelTarget.Precise,
    )

    @Test fun preciseTransferHasItsOwnSpaceAndDoesNotOfferBaseRedownload() {
        var state by mutableStateOf(precise)
        var cancelled = 0
        var retry = 0
        compose.setContent {
            ProvideUiLocalization {
                labels = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp).padding(16.dp)) {
                        Box(Modifier.testTag("quality")) {
                            GroupCard {
                                TranscriptionQuality(false, true, state, { cancelled++ }, { retry++ }) {}
                            }
                        }
                        Spacer(Modifier.height(16.dp))
                        SpeechModelsCard(true, accelerationDisplay(true, false, labels), state,
                            { fail() }, { fail() }, {}, {}, {})
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText(label(R.string.asr_fast)).assertIsDisplayed()
        val title = compose.onNodeWithText(label(R.string.asr_downloading)).assertIsDisplayed()
        compose.onNodeWithText(labels.text(R.string.download_percent, 9)).assertIsDisplayed()
        compose.onNodeWithText(label(R.string.download_again)).assertDoesNotExist()
        val area = compose.onNodeWithTag("quality").getUnclippedBoundsInRoot()
        val cancel = compose.onNodeWithText(label(R.string.download_cancel)).assertIsDisplayed()
        val action = cancel.getUnclippedBoundsInRoot()
        assertTrue(title.getUnclippedBoundsInRoot().bottom + 12.dp <= action.top)
        assertTrue(action.bottom + 4.dp <= area.bottom && action.right <= area.right)
        cancel.performClick()
        assertEquals(1, cancelled)
        compose.runOnIdle { state = precise.finished(java.net.SocketTimeoutException()) }
        compose.onNodeWithText(label(R.string.download_cancel)).assertDoesNotExist()
        compose.onNodeWithText(label(R.string.retry)).performClick()
        assertEquals(1, retry)
    }

    @Test fun accelerationProgressAndRetrySitBelowTheChipRowAndNeverRetryBaseModels() {
        var state by mutableStateOf(precise.copy(target = SpeechModelTarget.Acceleration,
            message = UiMessage(R.string.acceleration_downloading)))
        var retries = 0
        compose.setContent {
            ProvideUiLocalization {
                labels = uiStrings()
                TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp).padding(16.dp)) {
                        SpeechModelsCard(true, accelerationDisplay(false, false, labels), state,
                            { fail() }, {}, {}, { retries++ }, {})
                    }
                }
            }
        }
        compose.waitForIdle()
        val chip = compose.onNodeWithText(label(R.string.acceleration)).getUnclippedBoundsInRoot()
        assertTrue(compose.onNodeWithText(label(R.string.acceleration_downloading)).getUnclippedBoundsInRoot().top >= chip.bottom)
        compose.onNodeWithText(label(R.string.prepare)).assertDoesNotExist()
        compose.runOnIdle { state = state.finished(java.net.SocketTimeoutException()) }
        compose.onNodeWithText(label(R.string.retry)).performClick()
        assertEquals(1, retries)
    }

    @Test fun unknownLengthUpdateShowsBytesWithoutInventingAPercentageAndFitsLargeText() {
        val update = AppUpdate("2.3.4", "https://example.invalid/release")
        var cancelled = false
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                ProvideUiLocalization {
                    labels = uiStrings()
                    TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.JADE)) {
                        Box(Modifier.safeDrawingPadding().width(288.dp).testTag("panel")) {
                            UpdateStatus(update, Install.Downloading(1_500_000, null), Modifier, home = true,
                                start = { fail() }, cancel = { cancelled = true }, skip = { fail() })
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("%", substring = true).assertDoesNotExist()
        val bytes = compose.onNodeWithText("1.50", substring = true).assertIsDisplayed().getUnclippedBoundsInRoot()
        val cancel = compose.onNodeWithText(label(R.string.download_cancel)).assertIsDisplayed()
        val action = cancel.getUnclippedBoundsInRoot()
        val panel = compose.onNodeWithTag("panel").getUnclippedBoundsInRoot()
        assertTrue(action.right <= panel.right && bytes.right <= panel.right)
        assertTrue(bytes.bottom <= action.top || bytes.right <= action.left)
        cancel.performClick()
        assertTrue(cancelled)
    }
}
