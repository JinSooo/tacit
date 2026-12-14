package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.awaitCancellation
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.summary.*

/** No phone vault, worker or provider requests. Exercise the real controls with an in-memory configuration. */
class SummarySettingsTest {
    @get:Rule val compose = createComposeRule()
    private lateinit var strings: UiStrings
    private var state by mutableStateOf<JSONObject?>(null)
    private val probes = mutableListOf<SummaryModel>()
    private var saves = 0
    private val deepSeek = openAIPresets.first { it.id == "deepseek" }
    private val original = SummaryModel(deepSeek.base, "personal-model", "synthetic-old")

    private fun render(compact: Boolean = false, probe: suspend () -> Unit = {}) {
        compose.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides if (compact) Density(density.density, 1.6f) else density) {
                ProvideUiLocalization {
                    strings = uiStrings()
                    TacitTheme(Appearance(if (compact) DisplayMode.DARK else DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        Surface(color = tacitColors.paper) {
                            Column(Modifier.safeDrawingPadding().width(if (compact) 320.dp else 400.dp)
                                .verticalScroll(rememberScrollState()).padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(16.dp)) {
                                SummarySettingsPanel(state, {}, test = { probes += it; probe() },
                                    save = { model, turnOn ->
                                        saves++
                                        state = savedSummaryModel(state, model, turnOn)
                                    },
                                    disable = { error("Unexpected switch") }, deleteKey = { error("Unexpected removal") })
                            }
                        }
                    }
                }
            }
        }
    }

    private fun label(id: Int) = compose.onNodeWithText(strings.text(id))
    private fun search(id: Int, query: String) =
        compose.onNodeWithContentDescription(strings.text(id)).performTextInput(query)

    @Test fun firstRunSearchesByModelThenTestsAndEnablesOnlyOnExplicitSave() {
        render()
        label(R.string.summary_automatic).assertDoesNotExist()
        compose.onNode(hasSetTextAction()).assertDoesNotExist()
        label(R.string.summary_configure).performClick()
        search(R.string.summary_search_services, "deepseek-flash")
        compose.onNodeWithText("DeepSeek").performClick()
        label(R.string.service_address).assertDoesNotExist()
        label(R.string.summary_save_enable).assertDoesNotExist()
        compose.onNodeWithText(deepSeek.defaultModel("minute")).performClick()
        compose.onNode(hasText(deepSeek.defaultModel("minute")) and isSelectable()).assertIsSelected()
        search(R.string.summary_search_models, "museum-new")
        label(R.string.summary_use_name).performClick()
        compose.onNodeWithText("museum-new").assertIsDisplayed()
        compose.onNode(hasSetTextAction()).performTextInput("synthetic")
        compose.runOnIdle { assertNull(state); assertTrue(probes.isEmpty()) }
        label(R.string.summary_save_enable).performScrollTo().performClick()
        label(R.string.summary_automatic).assertExists()
        compose.onNode(hasSetTextAction()).assertDoesNotExist()
        compose.onNodeWithText("museum-new").assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(SummaryModel(deepSeek.base, "museum-new", "synthetic"), probes.single())
            assertEquals(probes.single(), state?.summaryModelConfig())
            assertEquals(true, state?.getBoolean("enabled"))
            assertEquals(1, saves)
        }
    }

    @Test fun theModelShownInServiceSearchIsSelectedAndSavedEvenForAnExistingProvider() {
        state = summaryModelJson(false, original)
        render()
        compose.onNodeWithText(original.model).performClick()
        compose.onNodeWithText("DeepSeek").performClick()
        compose.onNode(hasText("DeepSeek") and isSelectable()).assertIsSelected()
        val alternate = deepSeek.recommended().last()
        search(R.string.summary_search_services, alternate)
        compose.onNode(hasText("DeepSeek") and hasText(alternate) and hasClickAction()).performClick()
        compose.onNodeWithText(alternate).assertExists()
        label(R.string.summary_test_save).performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(original.copy(model = alternate), probes.single())
            assertEquals(probes.single(), state?.summaryModelConfig())
            assertEquals(false, state?.getBoolean("enabled"))
        }
    }

    @Test fun failedReplacementKeepsDisabledConfigurationAndNeverSendsItsKeyToAnotherProvider() {
        state = summaryModelJson(false, original)
        render(compact = true) { throw SummaryFailure(SummaryError.AUTH) }
        compose.onNodeWithText(original.model).performClick()
        compose.onNode(hasSetTextAction()).performTextInput("discard-this")
        compose.onNodeWithText("DeepSeek").performClick()
        search(R.string.summary_search_services, "moonshot")
        compose.onNodeWithText("Kimi").performClick()
        label(R.string.summary_test_save).assertDoesNotExist()
        compose.onNode(hasSetTextAction()).performTextInput("synthetic-new")
        label(R.string.summary_test_save).performScrollTo().performClick()
        label(R.string.model_error_auth).assertExists()
        label(R.string.cancel).performScrollTo().performClick()
        compose.onNodeWithText(original.model).assertExists()
        compose.runOnIdle {
            assertEquals("synthetic-new", probes.single().key)
            assertEquals("kimi", openAIPreset(probes.single().base)?.id)
            assertEquals(original, state?.summaryModelConfig())
            assertEquals(false, state?.getBoolean("enabled"))
            assertEquals(0, saves)
        }
    }

    @Test fun cancellingAnInFlightTestKeepsTheDraftAndDoesNotApplyIt() {
        state = summaryModelJson(true, original)
        render { awaitCancellation() }
        compose.onNodeWithText(original.model).performClick()
        compose.onNode(hasSetTextAction()).performTextInput("synthetic-replacement")
        label(R.string.summary_test_save).performScrollTo().performClick()
        label(R.string.testing_connection).assertExists()
        label(R.string.cancel).performClick()
        label(R.string.summary_test_save).assertExists()
        compose.runOnIdle { assertEquals(original, state?.summaryModelConfig()); assertEquals(0, saves) }
    }

    @Test fun changingOnlyTheGatewayPathDropsSavedAndTypedKeysAndHidesDelete() {
        val saved = original.copy(base = "https://gateway.example/museum/v1")
        state = summaryModelJson(true, saved)
        render()
        label(R.string.delete_api_key).assertDoesNotExist()
        compose.onNodeWithText(original.model).performClick()
        label(R.string.delete_api_key).assertExists()
        label(R.string.api_key_set).performTextInput("synthetic-unsaved")
        label(R.string.service_address).performTextReplacement("https://gateway.example/orchard/v1")
        label(R.string.api_key_set).assertDoesNotExist()
        label(R.string.delete_api_key).assertDoesNotExist()
        label(R.string.summary_test_save).performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals("", probes.single().key)
            assertEquals("https://gateway.example/orchard/v1", probes.single().base)
        }
    }
}
