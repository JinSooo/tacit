package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioRestore
import top.jinso.tacit.audio.RestorePhase
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

class RecordingFormatSettingsTest {
    @get:Rule val compose = createComposeRule()

    @Test fun largeTextKeepsTheFormatDescriptionReadableAboveTheLongRestoreAction() {
        lateinit var labels: UiStrings
        compose.setContent {
            val density = LocalDensity.current.density
            CompositionLocalProvider(LocalDensity provides Density(density, 1.65f)) {
                ProvideUiLocalization {
                    labels = uiStrings()
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        Column(Modifier.safeDrawingPadding().width(248.dp).verticalScroll(rememberScrollState())) {
                            RecordingFormatSettings(AudioRestore(RestorePhase.NORMAL), false, {}, {})
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        val description = compose.onNodeWithText(labels.text(R.string.audio_format_packing)).getUnclippedBoundsInRoot()
        val action = compose.onNodeWithText(labels.text(R.string.audio_format_restore))
        assertTrue(description.right - description.left >= 200.dp)
        assertTrue(action.getUnclippedBoundsInRoot().top >= description.bottom)
        action.performScrollTo().assertIsDisplayed().performClick()
        compose.onNodeWithText(labels.text(R.string.audio_format_message)).assertExists()
    }

    @Test fun restoreRequiresConfirmationAndPartialPassNeverOffersAReadyState() {
        var state by mutableStateOf(AudioRestore(RestorePhase.NORMAL))
        var restore = 0
        var resume = 0
        lateinit var strings: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp).padding(16.dp)) {
                        RecordingFormatSettings(state, false, { restore++ }, { resume++ })
                    }
                }
            }
        }
        compose.waitForIdle()
        fun label(id: Int) = compose.onNodeWithText(strings.text(id))
        label(R.string.audio_format_restore).performClick()
        label(R.string.audio_format_message).assertIsDisplayed()
        label(R.string.cancel).performClick()
        compose.runOnIdle { assertEquals(0, restore) }
        label(R.string.audio_format_restore).performClick()
        compose.onNode(hasText(strings.text(R.string.audio_format_restore)) and hasAnyAncestor(isDialog())).performClick()
        compose.runOnIdle { assertEquals(1, restore); state = AudioRestore(RestorePhase.RESTORING, 12, 24) }
        compose.onNodeWithText(strings.text(R.string.audio_format_progress, 12, 24)).assertIsDisplayed()
        label(R.string.audio_format_resume).assertDoesNotExist()
        compose.runOnIdle { state = AudioRestore(RestorePhase.SPACE) }
        label(R.string.audio_format_space).assertIsDisplayed()
        label(R.string.audio_format_ready).assertDoesNotExist()
        label(R.string.retry).performClick()
        compose.runOnIdle { assertEquals(2, restore); state = AudioRestore(RestorePhase.READY) }
        label(R.string.audio_format_ready).assertIsDisplayed()
        label(R.string.audio_format_resume).performClick()
        compose.runOnIdle { assertEquals(1, resume) }
    }
}
