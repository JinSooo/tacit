package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.*
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

class FamiliarVoiceEditorTest {
    @get:Rule val compose = createComposeRule()
    private lateinit var strings: UiStrings
    private val sample = VoiceSource("current", "2", 0, listOf(
        VoicePart(TranscriptAudio("current", "here", 0, 0, 96_000), 96_000)
    ))
    private var draft by mutableStateOf(ConversationAliasDraft(ConversationPointSource("current", "current", 0), null, ""))

    private fun show(reference: VoiceSource?) {
        val result = VoiceReview(sample, false, VoiceRow("old", "小满", 1_800_000_000_000L, reference))
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.width(320.dp).padding(12.dp)) {
                        ParticipantNameEditor(draft, false, false, { draft = draft.withName(it) }, {})
                        VoiceReviewContent(result, draft, false, { draft = it }) { _, id ->
                            Text(id ?: "current")
                        }
                    }
                }
            }
        }
        // The first activity after an instrumentation install can be composed
        // before the host has attached its semantics tree to the window.
        compose.waitUntil(timeoutMillis = 5_000) {
            compose.onAllNodesWithText("current").fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
    }

    @Test fun adoptingANameDoesNotTeachAndChangingItClearsConsent() {
        show(sample.copy(root = "old"))
        compose.onNodeWithText("old").assertIsDisplayed()
        compose.onNodeWithText("current").assertIsDisplayed()
        val remember = compose.onNodeWithText(strings.text(R.string.voice_save_local))
        val consent = compose.onNodeWithText(strings.text(R.string.voice_save_consent))
        remember.assertIsNotEnabled().assertIsOff()
        compose.onNodeWithText(strings.text(R.string.voice_compare_use)).performClick()
        compose.runOnIdle { assertEquals("小满", draft.input); assertTrue(draft.canSave); assertNull(draft.teaching) }
        remember.assertIsEnabled().assertIsOff().performClick()
        consent.assertIsDisplayed()
        compose.runOnIdle { assertEquals(sample, draft.teaching) }
        compose.onNode(hasSetTextAction()).performTextReplacement("新芽")
        remember.assertIsOff()
        consent.assertDoesNotExist()
        compose.runOnIdle { assertTrue(draft.canSave); assertNull(draft.teaching) }
    }

    @Test fun unavailableAudioKeepsTheNameWithoutADeadPlayButton() {
        show(null)
        compose.onNodeWithText(strings.text(R.string.voice_source_expired)).assertIsDisplayed()
        compose.onNodeWithText("old").assertDoesNotExist()
        compose.onNodeWithText(strings.text(R.string.voice_compare_use)).performClick()
        compose.runOnIdle { assertEquals("小满", draft.input); assertNull(draft.teaching) }
    }

    private val fixtures = listOf("小满", "夏至", "小满", "麦冬", "新芽", "小路", "云舟", "Alex").mapIndexed { i, name ->
        VoiceRow("voice-$i", name, 1_800_000_000_000L - 3_600_000L * i, sample.takeUnless { i == 2 })
    }
    private var rows by mutableStateOf(fixtures)
    private val actions = mutableListOf<Pair<String, String?>>()
    private var picked: String? = null

    private fun showDirectory(picking: Boolean = false) {
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp).verticalScroll(rememberScrollState()).padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        VoiceDirectory(rows, choose = if (picking) ({ picked = it }) else null, stop = {}, edit = { row, name ->
                            actions.add(row.id to name)
                            rows = rows.mapNotNull { if (it.id != row.id) it else name?.let { row.copy(name = it) } }
                        }) { row -> Text("listen-" + row.id) }
                    }
                }
            }
        }
        compose.waitUntil(timeoutMillis = 5_000) {
            compose.onAllNodesWithText("小满").fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
    }

    private fun manage() = compose.onAllNodes(hasContentDescription("小满", substring = true) and hasClickAction())

    @Test fun groupedDirectorySearchAndPickNeverOfferManagementInTheEditor() {
        showDirectory(picking = true)
        val search = compose.onNode(hasSetTextAction())
        search.performTextReplacement("not present")
        compose.onNodeWithText(strings.text(R.string.voice_no_match)).assertIsDisplayed()
        search.performTextReplacement("  aLeX  ")
        compose.onNodeWithText("Alex").assertIsDisplayed()
        compose.onNodeWithText("小满").assertDoesNotExist()
        search.performTextReplacement("小")
        compose.onNodeWithText("小满").performClick()
        compose.onNodeWithText("listen-voice-0").assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.voice_source_expired)).assertIsDisplayed()
        manage().assertCountEquals(0)
        compose.onNodeWithText(strings.text(R.string.voice_compare_use)).performClick()
        compose.runOnIdle { assertEquals("小满", picked); assertTrue(actions.isEmpty()) }
    }

    @Test fun managementConfirmsOneForgetAndCorrectsOneExpiredSample() {
        showDirectory()
        compose.onNodeWithText("小满").performClick()
        manage().assertCountEquals(2)[1].performClick()
        compose.onNodeWithText(strings.text(R.string.voice_rename)).performClick()
        val input = compose.onNode(hasSetTextAction() and hasAnyAncestor(isDialog()))
        input.performTextReplacement("我")
        val save = compose.onNodeWithText(strings.text(R.string.save))
        save.assertIsNotEnabled()
        input.performTextReplacement("夏至")
        save.performClick()
        compose.runOnIdle { assertEquals(listOf("voice-2" to "夏至"), actions) }
        compose.onNodeWithText("小满").performClick()
        manage().assertCountEquals(1)[0].performClick()
        compose.onNodeWithText(strings.text(R.string.voice_forget_action)).performClick()
        compose.onNodeWithText(strings.text(R.string.cancel)).performClick()
        compose.runOnIdle { assertEquals(1, actions.size) }
        manage()[0].performClick()
        compose.onNodeWithText(strings.text(R.string.voice_forget_action)).performClick()
        compose.onNodeWithText(strings.text(R.string.voice_forget_confirm)).performClick()
        compose.onNodeWithText("小满").assertDoesNotExist()
        compose.runOnIdle {
            assertEquals("voice-0" to null, actions.last())
            assertEquals(listOf("voice-1", "voice-2"), rows.filter { it.name == "夏至" }.map { it.id })
        }
    }
}
