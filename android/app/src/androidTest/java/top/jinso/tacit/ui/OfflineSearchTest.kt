package top.jinso.tacit.ui

import android.content.ContextWrapper
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.*
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.*
import java.io.File
import java.util.UUID

class OfflineSearchTest {
    @get:Rule val compose = createComposeRule()
    private val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
    private val id = "offline-${UUID.randomUUID()}"
    private val names = mutableSetOf<String>()
    private val isolated = object : ContextWrapper(app) {
        override fun getNoBackupFilesDir() = File(app.noBackupFilesDir, id).apply { mkdirs() }
        override fun getSharedPreferences(name: String, mode: Int) =
            app.getSharedPreferences("$id-$name".also(names::add), mode)
    }
    private val clock = TimelineClock()
    private lateinit var hub: OfflineSearchHub
    private lateinit var vault: Vault
    private lateinit var sync: SyncCoordinator
    private lateinit var labels: UiStrings
    private lateinit var language: AppLang
    private var showing by mutableStateOf(true)
    private val question = "一共有多少条记录？"

    @Before fun pairAndPull() {
        val preferences = Preferences(isolated).apply { setEnabled(Sources.AUDIO, true) }
        vault = Vault(isolated, preferences)
        hub = OfflineSearchHub(clock)
        hub.pair(isolated, vault)
        sync = SyncCoordinator(app, { vault }, EncryptedTimelineDisk(isolated), SyncObservations { _, _ -> })
        runBlocking { sync.refreshTimeline() }
        assertEquals("松林展览旧场馆", sync.timelineSnapshots.value.days.getValue(clock.today).items.single().title)
    }

    @After fun cleanup() {
        try {
            compose.runOnIdle { showing = false }
            compose.waitForIdle()
            if (::hub.isInitialized) hub.close()
        } finally {
            if (::vault.isInitialized) vault.close()
            File(app.noBackupFilesDir, id).deleteRecursively()
            names.forEach(app::deleteSharedPreferences)
        }
    }

    private fun openSearch() {
        val state = ConversationSearchState().apply { focusedOnce = true }
        compose.setContent {
            if (showing) ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    labels = uiStrings()
                    language = uiFormat().lang
                    val timeline by sync.timelineSnapshots.collectAsState()
                    ConversationSearchPage(state, vault, app, clock, timeline.invalidation, {}, { _, _ -> }, { _, _ -> },
                        timelineDays = timeline.localDays(clock.now, clock.zone), sync = sync)
                }
            }
        }
        compose.waitForIdle()
    }

    private fun visible(matcher: SemanticsMatcher) {
        compose.waitUntil(15_000) { compose.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(matcher).assertIsDisplayed()
    }

    private fun query(text: String) = compose.onNode(hasSetTextAction()).performTextReplacement(text)

    private fun ask() {
        query(question)
        visible(hasText(labels.text(R.string.search_ask_computer)))
        compose.onNodeWithText(labels.text(R.string.ask)).assertIsEnabled().performClick()
    }

    private fun seeComputerAnswer(number: Int) {
        visible(hasText(labels.text(R.string.ask_computer_scope)))
        compose.onNodeWithText("电脑回执第${number}次 [1]").assertIsDisplayed()
        compose.onNodeWithText(labels.text(R.string.ask_phone_scope)).assertDoesNotExist()
        assertEquals(List(number) { question }, hub.questions.toList())
    }

    @Test fun offlineSearchAndPhoneAskSurviveUntilComputerCatchesUp() {
        // A count uses the real phone evidence lookup without needing an external completion service.
        vault.saveSummaryModel(JSONObject().put("model", "fixture").put("base", "http://127.0.0.1:1/v1"))
        openSearch()
        ask()
        seeComputerAnswer(1)

        hub.close()
        hub.revision = 2
        val draft = Draft(Sources.AUDIO, "对话", "我：松林展览门票已经印好。", clock.now.toEpochMilli() - 10_000,
            clock.now.toEpochMilli(), sourceRef = "test-ticket", method = "asr")
        val record = requireNotNull(vault.ingest(draft))
        assertEquals(1, vault.pendingCount())
        query("松林")
        visible(hasContentDescription("门票已经印好", substring = true))
        visible(hasContentDescription("松林展览旧场馆", substring = true))
        compose.onNodeWithContentDescription("松林展览新场馆", substring = true).assertDoesNotExist()
        ask()
        visible(hasText(labels.text(R.string.ask_phone_scope)))
        val count = if (language == AppLang.ZH) "共 1 条" else "Found one record"
        compose.onNodeWithText(count, substring = true).assertIsDisplayed()
        compose.onNodeWithText(labels.text(R.string.ask_computer_scope)).assertDoesNotExist()
        assertEquals(listOf(question), hub.questions.toList())
        assertTrue(hub.uploads.isEmpty())
        assertEquals(draft.body, vault.get(record)?.body)

        hub.restart()
        // Run the same round as SyncWorker twice, with timeline delivery deliberately held back.
        repeat(2) {
            runBlocking(Dispatchers.IO) { sync.run(retry = false) }
            assertNull(vault.syncConnection()?.opt("error"))
            assertEquals(0, vault.pendingCount())
            assertEquals(record, hub.uploads.single().getString("id"))
            assertEquals(draft.body, hub.uploads.single().getString("body"))
        }
        // A route change cannot relabel the answer already on the screen.
        compose.onNodeWithText(labels.text(R.string.ask_phone_scope)).assertIsDisplayed()
        query("松林")
        visible(hasContentDescription("松林展览旧场馆", substring = true))
        ask()
        seeComputerAnswer(2)
        query("松林")
        runBlocking { sync.refreshTimeline() }
        visible(hasContentDescription("松林展览新场馆", substring = true))
        compose.onNodeWithContentDescription("松林展览旧场馆", substring = true).assertDoesNotExist()
        visible(hasContentDescription("门票已经印好", substring = true))
        assertEquals(draft.body, vault.get(record)?.body)
    }

    @Test fun unreachableComputerWithoutPhoneModelExplainsFailureThenHidesAsk() {
        hub.close()
        openSearch()
        ask()
        visible(hasText(labels.text(R.string.ask_computer_unavailable)))
        query("松林")
        visible(hasContentDescription("松林展览旧场馆", substring = true))
        compose.onNodeWithText(labels.text(R.string.ask)).assertDoesNotExist()
        query("不存在的展品")
        visible(hasText(labels.text(R.string.search_no_results)))
        compose.onNodeWithText(labels.text(R.string.search_ask_computer)).assertDoesNotExist()
        compose.onNodeWithText(labels.text(R.string.search_ask_phone)).assertDoesNotExist()
        assertTrue(hub.questions.isEmpty())
    }
}
