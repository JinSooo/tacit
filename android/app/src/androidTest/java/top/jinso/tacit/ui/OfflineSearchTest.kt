package top.jinso.tacit.ui

import android.content.ContextWrapper
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import net.zetetic.database.sqlcipher.SQLiteDatabase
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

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
    private var localRoots by mutableStateOf<Set<String>?>(emptySet())
    private var projectionReady by mutableStateOf(true)
    private var openedRows: List<AudioConversationRow>? = null
    private val searchState = ConversationSearchState().apply { focusedOnce = true }
    private val question = "一共有多少条记录？"

    @Before fun pairAndPull() {
        val preferences = Preferences(isolated).apply { setEnabled(Sources.AUDIO, true) }
        vault = Vault(isolated, preferences)
        hub = OfflineSearchHub(clock)
        hub.pair(isolated, vault)
        sync = SyncCoordinator(app, { vault }, EncryptedTimelineDisk(isolated), SyncObservations { _, _ -> },
            EncryptedTimelineOriginalDisk(isolated))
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
        compose.setContent {
            if (showing) ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    labels = uiStrings()
                    language = uiFormat().lang
                    val timeline by sync.timelineSnapshots.collectAsState()
                    var selected by remember { mutableStateOf<OriginalSelection?>(null) }
                    val original = selected
                    if (original != null) SelectedOriginalDetail(sync, original, timeline.invalidation) { selected = null }
                    else ConversationSearchPage(searchState, vault, app, clock, timeline.invalidation, {}, { _, _ -> },
                        onRemoteCitation = { viewer, evidence -> selected = AskOriginalSelection(viewer, evidence) },
                        timelineDays = timeline.localDays(clock.now, clock.zone).takeIf { projectionReady },
                        localRootIds = localRoots, onTimelineHit = { _, _, rows -> openedRows = rows },
                        sync = sync, onOriginalHit = { selected = it })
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

    /** Inject read failures only into the isolated SQLCipher connection, with no Vault change notification. */
    private fun fixtureSql(statement: String) = synchronized(vault) {
        val db = Vault::class.java.declaredFields.single { it.type == SQLiteDatabase::class.java }
            .apply { isAccessible = true }.get(vault) as SQLiteDatabase
        db.execSQL(statement)
    }

    @Test fun coldOfflineSearchLoadsPhoneIdentitiesAndSavedTitlesWithoutWaitingForHome() {
        val local = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "对话", "我：把纸灯带去入口。",
            sourceRef = "fixture-cold", method = "asr")))
        hub.close()
        sync = SyncCoordinator(app, { vault }, EncryptedTimelineDisk(isolated), SyncObservations { _, _ -> },
            EncryptedTimelineOriginalDisk(isolated))
        assertTrue(sync.timelineSnapshots.value.days.isEmpty())
        localRoots = null
        projectionReady = false
        openSearch()
        query("松林展览旧场馆")
        compose.waitUntil(15_000) { searchState.result != null && sync.timelineSnapshots.value.days.isNotEmpty() }
        compose.onNodeWithText(labels.text(R.string.search_no_results)).assertDoesNotExist()
        compose.runOnIdle { projectionReady = true }
        val title = hasContentDescription("松林展览旧场馆", substring = true)
        visible(title)
        assertNull(localRoots)
        compose.onNode(title).performClick()
        compose.runOnIdle {
            assertEquals(listOf(local), openedRows?.flatMap { it.records }?.map { it.id })
            localRoots = setOf(local)
        }
        visible(title)
        compose.onNodeWithText(labels.text(R.string.search_no_results)).assertDoesNotExist()
        assertTrue(hub.originalRequests.isEmpty())
    }

    @Test fun deletingFromDetailExplainsAudioCorrectionsAndComputerBeforeConfirmation() {
        val root = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "对话", "我：纸灯在门口。",
            sourceRef = "fixture-dialog", method = "asr")))
        val destination = requireNotNull(vault.syncConnection().liveDestination())
        val edit = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "修正", "我：纸灯在窗边。",
            corrects = root, method = "manual")))
        val original = requireNotNull(vault.get(root))
        var confirmed by mutableStateOf<String?>(null)
        compose.setContent {
            if (showing) ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    labels = uiStrings()
                    RecordDetail(original, vault, app, {}, {}, {}, { confirmed = it.id })
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText(labels.text(R.string.delete)).performClick()
        val local = hasText(labels.text(R.string.delete_record_audio), substring = true) and
            hasText(labels.quantity(R.plurals.delete_record_corrections_message, 1, countLabel(1)), substring = true)
        val computer = hasText(labels.text(R.string.delete_record_connected), substring = true)
        visible(local)
        compose.onNode(computer).assertDoesNotExist()
        // Sending starts while the original confirmation is still open, before a receipt.
        assertTrue(vault.uploadBatch(destination).any { it.first == root })
        val confirm = hasText(labels.text(R.string.delete)) and hasAnyAncestor(isDialog())
        compose.onNode(confirm).performClick()
        visible(local and computer and hasText(labels.text(R.string.delete_record_changed), substring = true))
        compose.onNodeWithText(labels.text(R.string.cancel)).performClick()
        compose.onNodeWithText(labels.text(R.string.delete_record_title)).assertDoesNotExist()
        assertNull(confirmed)
        assertNotNull(vault.get(root))
        assertNotNull(vault.get(edit))
        assertTrue(vault.pendingDeletes(destination).isEmpty())
        compose.onNodeWithText(labels.text(R.string.delete)).performClick()
        visible(local and computer)
        compose.onNode(confirm).performClick()
        compose.waitUntil(15_000) { confirmed == root }
        compose.onNodeWithText(labels.text(R.string.delete_record_title)).assertDoesNotExist()
    }

    @Test fun brokenSummaryConfigurationDoesNotHideEitherSearchAndRetryKeepsThePhrase() {
        val now = clock.now.toEpochMilli()
        val id = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "对话", "我：松林展览的纸灯在东门。", now - 5000, now,
            sourceRef = "fixture-lamp", method = "asr")))
        localRoots = setOf(id)
        fixtureSql("INSERT OR REPLACE INTO summary_model VALUES(1,'{')")
        openSearch()
        query("松林展览")
        val error = hasText(labels.text(R.string.summary_settings_unavailable))
        visible(error)
        visible(hasContentDescription("纸灯在东门", substring = true))
        visible(hasContentDescription("松林展览旧场馆", substring = true))
        fixtureSql("DELETE FROM summary_model")
        compose.onNodeWithText(labels.text(R.string.retry)).performClick()
        compose.waitUntil(15_000) { compose.onAllNodes(error).fetchSemanticsNodes().isEmpty() }
        assertEquals("松林展览", searchState.query)
        visible(hasContentDescription("纸灯在东门", substring = true))
        assertTrue(hub.questions.isEmpty())
    }

    @Test fun failedPhoneRefreshAfterDeletionKeepsOtherHitsAndOffersRetry() {
        val now = clock.now.toEpochMilli()
        fun record(ref: String, words: String) = requireNotNull(vault.ingest(
            Draft(Sources.AUDIO, "对话", words, now - 5000, now, sourceRef = ref, method = "asr")))
        val deleted = record("fixture-east", "我：纸船在东门。")
        val kept = record("fixture-west", "我：纸船在西门。")
        localRoots = setOf(deleted, kept)
        openSearch()
        query("纸船")
        val east = hasContentDescription("纸船在东门", substring = true)
        val west = hasContentDescription("纸船在西门", substring = true)
        visible(east)
        visible(west)
        synchronized(vault) {
            vault.delete(deleted)
            fixtureSql("CREATE TEMP VIEW own_summaries AS SELECT * FROM fixture_unavailable")
        }
        compose.runOnIdle {
            ReadingModel().apply { search = searchState }.recordDeleted(deleted, setOf(deleted))
            localRoots = setOf(kept)
        }
        visible(hasText(labels.text(R.string.retry)))
        compose.onNode(east).assertDoesNotExist()
        compose.onNode(west).assertIsDisplayed()
        fixtureSql("DROP VIEW temp.own_summaries")
        compose.onNodeWithText(labels.text(R.string.retry)).performClick()
        compose.waitUntil(15_000) { searchState.result?.failed == false }
        assertEquals("纸船", searchState.query)
        compose.onNode(east).assertDoesNotExist()
        compose.onNode(west).assertIsDisplayed()
    }

    private fun startInterruptedSearch(phrase: String) {
        // Reopen after negotiating history but losing the connection before saving its first page.
        val data = requireNotNull(vault.syncConnection())
        val owner = data.getString("hub") + ":" + data.getString("device")
        val disk = EncryptedTimelineDisk(isolated)
        disk.write(owner, requireNotNull(disk.read(owner)).put("shared_history", true))
        sync = SyncCoordinator(app, { vault }, disk, SyncObservations { _, _ -> }, EncryptedTimelineOriginalDisk(isolated))
        runBlocking { sync.refreshTimeline() }
        openSearch()
        query(phrase)
    }

    private fun searchWithInterruptedHistory(phrase: String) {
        startInterruptedSearch(phrase)
        visible(hasText(labels.text(R.string.search_history_incomplete)))
        compose.onNodeWithText(labels.text(R.string.search_no_results)).assertDoesNotExist()
        hub.offerHistory = true
        runBlocking { sync.refreshTimeline() }
    }

    @Test fun aQueuedRetryCannotRestartASuccessfulSyncButANewFailureStillRetries() = runBlocking(Dispatchers.IO) {
        val polls = java.util.concurrent.atomic.AtomicInteger()
        hub.onCleanup = { polls.incrementAndGet() }
        // The network returns and another trigger completes the pending work before its timer fires.
        val pairing = requireNotNull(vault.syncConnection())
        vault.saveSyncConnection(pairing.put("retryAt", 1L).put("failures", 1))
        sync.run(retry = false)
        val done = requireNotNull(vault.syncConnection())
        assertTrue(done.has("lastSync") && !done.has("retryAt"))
        assertEquals(1, polls.get())
        sync.run(retry = true)
        assertEquals("A recovered pairing has no failed round to repeat", 1, polls.get())

        vault.saveSyncConnection(done.put("retryAt", 1L).put("failures", 1))
        sync.run(retry = true)
        assertEquals(2, polls.get())
        val recovered = requireNotNull(vault.syncConnection())
        assertFalse(recovered.has("retryAt"))

        // Contact with the computer alone is not proof of delivery. Simulate interruption after the handshake.
        recovered.put("retryAt", System.currentTimeMillis() + 60_000L).put("failures", 1)
        directSyncRecovered(recovered, recovered.getString("last"), vault::saveSyncConnection)
        sync.run(retry = true)
        assertEquals(3, polls.get())
        assertFalse(requireNotNull(vault.syncConnection()).has("retryAt"))
    }

    @Test fun anEmptyAudioCleanupCannotBlockAnUnrelatedUpload() = runBlocking(Dispatchers.IO) {
        val now = clock.now.toEpochMilli()
        val local = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "对话", "我：展柜已经上锁。", now - 5000, now,
            sourceRef = "test-cabinet", method = "asr")))
        val polls = java.util.concurrent.atomic.AtomicInteger()
        val receipts = java.util.concurrent.atomic.AtomicInteger()
        hub.onCleanup = { polls.incrementAndGet() }
        hub.audioAckStatus = { receipts.incrementAndGet(); 503 }
        sync.run(retry = false)
        assertEquals("An empty cleanup must not hold the upload for another round", 0, vault.pendingCount())
        assertEquals(local, hub.uploads.single().getString("id"))
        assertEquals(1, polls.get())
        assertEquals(0, receipts.get())
        assertNull(vault.syncConnection()?.opt("error"))
    }

    /** Disconnecting used to drop the queue, so a recording deleted offline stayed searchable on the computer. */
    @Test fun disconnectingTellsTheComputerAboutOfflineDeletionsBeforeLeaving() = runBlocking(Dispatchers.IO) {
        val now = clock.now.toEpochMilli()
        fun record(ref: String) = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "对话", "我：展品已经到齐。", now - 5000, now,
            sourceRef = ref, method = "asr")))
        val deleted = listOf(record("test-shelf"), record("test-drawer"))
        sync.run(retry = false)
        assertEquals(deleted.toSet(), hub.uploads.map { it.getString("id") }.toSet())
        hub.close()
        deleted.forEach(vault::delete)

        assertFalse("The computer is out of reach and must not be forgotten yet", sync.disconnect())
        assertNotNull(vault.syncConnection())

        hub.restart()
        assertTrue(sync.disconnect())
        assertNull(vault.syncConnection())
        withTimeout(10_000) { while ("leave" !in hub.farewells) kotlinx.coroutines.delay(20) }
        assertEquals(deleted.toSet(), hub.farewells.dropLast(1).toSet())
        assertEquals("leave", hub.farewells.last())
    }

    @Test fun disconnectingAnywayLeavesOfflineDeletionsOnTheComputer() = runBlocking(Dispatchers.IO) {
        val now = clock.now.toEpochMilli()
        val deleted = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "对话", "我：展品已经到齐。", now - 5000, now,
            sourceRef = "test-shelf", method = "asr")))
        sync.run(retry = false)
        hub.close()
        vault.delete(deleted)
        assertTrue(sync.disconnect(leaveDeletes = true))
        assertNull(vault.syncConnection())
        assertNull(vault.get(deleted))
    }

    @Test fun refreshingAMixedSegmentFetchesOnlyTheMissingComputerOriginalOnce() = runBlocking {
        val now = clock.now.toEpochMilli()
        val local = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "对话", "我：展品已经到齐。", now - 5000, now,
            sourceRef = "test-delivery", method = "asr")))
        hub.phoneRecord = local
        hub.revision++
        val data = requireNotNull(vault.syncConnection())
        vault.saveSyncConnection(data.put("lastSync", System.currentTimeMillis()))
        repeat(2) { sync.run(retry = false, fromForeground = true) }
        assertEquals(setOf("desktop", local), sync.timelineSnapshots.value.days.getValue(clock.today).items.single().recordIds)
        assertEquals(listOf(listOf("desktop")), hub.originalRequests.toList())
        hub.close()
        assertNotNull(vault.get(local))
        assertEquals("请在午后把蓝色风铃挂在入口。", sync.cachedTimelineOriginals(setOf("desktop"), TimelineOriginalAccess.DETAIL).single().body)
    }

    @Test fun aWorkerKeepsItsTurnUntilDirectHistoryIsSavedWithoutBlockingTheRecentTimeline() = runBlocking {
        // A quick reopen still needs the history even if recent uploads already succeeded.
        val data = requireNotNull(vault.syncConnection())
        vault.saveSyncConnection(data.put("lastSync", System.currentTimeMillis()))
        val requested = CountDownLatch(1)
        val release = CountDownLatch(1)
        hub.historyStatus = {
            requested.countDown()
            check(release.await(4, TimeUnit.SECONDS))
            200
        }
        hub.offerHistory = true
        val worker = async(Dispatchers.IO) { sync.run(retry = false, fromForeground = true) }
        val finishedEarly = try {
            assertTrue("The direct history request never arrived", requested.await(8, TimeUnit.SECONDS))
            assertTrue(sync.timelineSnapshots.value.days.isNotEmpty())
            withTimeoutOrNull(300) { worker.await(); true }
        } finally {
            release.countDown()
        }
        worker.await()
        val owner = data.getString("hub") + ":" + data.getString("device")
        val disk = EncryptedTimelineOriginalDisk(isolated)
        assertNull("The worker reported success with its first history page still in flight", finishedEarly)
        assertTrue("The page must be checkpointed before success", disk.scan(owner).daysDone)
        assertTrue("The old record must survive closing the app", "old" in disk.shared(owner, setOf("old")))
    }

    @Test fun aRevokedHistoryReadDropsTheEditGrantBeforeTheWorkerFinishes() = runBlocking {
        val data = requireNotNull(vault.syncConnection())
        vault.saveSyncConnection(data.put("lastSync", System.currentTimeMillis()))
        val queued = CountDownLatch(1)
        hub.sharedRevision = 7
        hub.historyStatus = {
            val grant = requireNotNull(vault.syncConnection().sharedGrant())
            val record = TimelineOriginal("desktop", "manual.note", "展品", "展台在北门", clock.now,
                cacheable = true, versionId = "first")
            if (vault.queueSharedWrite(SharedWrite.correct(grant, record, "展台在西门"))) queued.countDown()
            403
        }
        hub.offerHistory = true
        withTimeout(10_000) {
            withContext(Dispatchers.IO) { sync.run(retry = false, fromForeground = true) }
        }
        assertEquals(0L, queued.count)
        assertTrue("The revoked view must be gone", sync.timelineSnapshots.value.days.isEmpty())
        val paired = requireNotNull(vault.syncConnection())
        assertEquals(data.getString("device"), paired.getString("device"))
        assertFalse("A phone without read access cannot keep its edit grant", paired.has("shared_revision"))
        assertTrue("An edit queued under the revoked grant cannot be replayed", vault.pendingSharedWrites().isEmpty())
    }

    @Test fun partialResultsKeepTheWarningUntilHistoryCatchesUp() {
        startInterruptedSearch("松林展览")
        val partial = hasText(labels.text(R.string.search_history_partial))
        val match = hasContentDescription("松林展览", substring = true)
        visible(match)
        visible(partial)
        compose.onNodeWithText(labels.text(R.string.search_no_results)).assertDoesNotExist()
        compose.onNodeWithText(labels.text(R.string.search_history_incomplete)).assertDoesNotExist()
        hub.offerHistory = true
        runBlocking { sync.refreshTimeline() }
        compose.waitUntil(15_000) { compose.onAllNodes(partial).fetchSemanticsNodes().isEmpty() }
        visible(match)
        assertTrue(hub.questions.isEmpty())
    }

    @Test fun anOldMatchReplacesTheWarningWithoutRetyping() {
        searchWithInterruptedHistory("海棠木印章")
        visible(hasContentDescription("海棠木印章", substring = true))
        compose.onNodeWithText(labels.text(R.string.search_history_incomplete)).assertDoesNotExist()
        compose.onNodeWithText(labels.text(R.string.search_no_results)).assertDoesNotExist()
        assertTrue(hub.questions.isEmpty())
    }

    @Test fun theLastDayCanMatchEvenIfTheOriginalTextWasAMiss() {
        searchWithInterruptedHistory("冬季展品清点")
        val miss = hasText(labels.text(R.string.search_no_results))
        val title = hasContentDescription("冬季展品清点", substring = true)
        compose.waitUntil(15_000) {
            compose.onAllNodes(miss).fetchSemanticsNodes().isNotEmpty() ||
                compose.onAllNodes(title).fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNode(miss).assertDoesNotExist()
        compose.onNode(title).assertIsDisplayed()
        compose.onNodeWithText(labels.text(R.string.search_history_incomplete)).assertDoesNotExist()
    }

    @Test fun afterBackfillAnUnchangedMissOnlySpeaksForThisPhone() {
        searchWithInterruptedHistory("青竹书架")
        visible(hasText(labels.text(R.string.search_no_results)))
        compose.onNodeWithText(labels.text(R.string.search_history_incomplete)).assertDoesNotExist()
        assertTrue(hub.questions.isEmpty())
    }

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

    // Opening a citation removed the search page and threw the answer away, so checking one source meant asking again
    // (found on 2026-12-17).
    @Test fun anAnswerIsStillThereAfterCheckingItsSource() {
        openSearch()
        ask()
        seeComputerAnswer(1)
        compose.onNodeWithText("电脑回执第1次 [1]").performFirstLinkClick()
        visible(hasText("请在午后把蓝色风铃挂在入口。"))
        compose.onNodeWithContentDescription(labels.text(R.string.back)).performClick()
        seeComputerAnswer(1)
        // Withdrawn records take the answers that quote them along, wherever the reader is.
        compose.onNodeWithText("电脑回执第1次 [1]").performFirstLinkClick()
        visible(hasText("请在午后把蓝色风铃挂在入口。"))
        sync.withdrawTimelineRecords(setOf("desktop"))
        compose.onNodeWithContentDescription(labels.text(R.string.back)).performClick()
        compose.waitUntil(15_000) { compose.onAllNodesWithText("电脑回执第1次 [1]").fetchSemanticsNodes().isEmpty() }
        assertEquals(listOf(question), hub.questions.toList())
    }

    @Test fun offlineSearchFindsTheOriginalEvenWhenNeitherTitleNorDescriptionContainsIt() {
        val ids = setOf("desktop")
        runBlocking { sync.timelineOriginals(ids, TimelineOriginalAccess.DETAIL) }
        hub.close()
        val saved = runBlocking { sync.cachedTimelineOriginals(ids, TimelineOriginalAccess.DETAIL) }
        assertEquals("请在午后把蓝色风铃挂在入口。", saved.single().body)
        openSearch()
        query("蓝色风铃")
        val match = hasContentDescription("蓝色风铃", substring = true)
        val empty = hasText(labels.text(R.string.search_no_results))
        compose.waitUntil(15_000) { compose.onAllNodes(match or empty).fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(match).assertIsDisplayed().performClick()
        visible(hasText(saved.single().body))
        sync.withdrawTimelineRecords(ids)
        visible(hasText(labels.text(R.string.originals_empty)))
        compose.onNodeWithText(saved.single().body).assertDoesNotExist()
        assertTrue(hub.questions.isEmpty())
    }

    @Test fun encryptedOutboxSurvivesReopenButNeverReplaysAcrossGrants() {
        val data = vault.syncConnection()!!.put("role", "view").put("shared_revision", 2)
        vault.saveSyncConnection(data)
        val grant = data.sharedGrant()!!
        val record = TimelineOriginal("desktop", "manual.note", "风铃", "展台在北门", java.time.Instant.now(),
            cacheable = true, versionId = "first")
        val edit = SharedWrite.correct(grant, record, "展台在西门")
        assertTrue(vault.queueSharedWrite(edit))
        vault.close()
        vault = Vault(isolated, Preferences(isolated))
        assertEquals(edit.id, vault.pendingSharedWrites().single().id)
        vault.finishSharedWrite(edit, blocked = true)
        assertTrue(vault.pendingSharedWrites().isEmpty())
        assertEquals(edit.text, vault.pendingSharedWrites(blocked = true).single().text)
        val deletion = SharedWrite.delete(grant, record.copy(id = "another"))
        assertTrue(vault.queueSharedWrite(deletion))
        assertFalse(vault.withdrawSharedWrites(grant.copy(revision = 1), setOf(record.id)))
        assertTrue(vault.withdrawSharedWrites(grant, setOf(record.id)))
        assertTrue(vault.pendingSharedWrites(blocked = true).isEmpty())
        assertEquals(deletion.id, vault.pendingSharedWrites().single().id)
        assertTrue(vault.queueSharedWrite(edit))
        vault.finishSharedWrite(edit, blocked = true)
        vault.saveSyncConnection(data.put("shared_revision", 4))
        assertTrue(vault.pendingSharedWrites().isEmpty())
        assertTrue(vault.pendingSharedWrites(blocked = true).isEmpty())
        assertFalse(vault.queueSharedWrite(deletion))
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
