package top.jinso.tacit.ui

import android.content.ContextWrapper
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.EditHints
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sync.uploadBatch
import top.jinso.tacit.sources.Sources
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class ConversationContentTest {
    @Test fun theFirstRawFrameAlreadyShowsBothCitedLinesInPlace() = checkPointJump(pendingSearch = false)

    @Test fun aPointTappedWhileLoadingWinsOverTheSearchThatOpenedThePage() = checkPointJump(pendingSearch = true)

    @Test fun closingFindReturnsToTheMatchedParagraph() = checkClosingFind(browse = false)

    @Test fun closingFindAfterScrollingKeepsTheBrowsedOriginals() = checkClosingFind(browse = true)

    @OptIn(ExperimentalTestApi::class)
    private fun checkClosingFind(browse: Boolean) = isolated { vault ->
        val body = (0..29).joinToString("\n") {
            val speaker = if (it % 2 == 0) "我" else "对方 1"
            "[10:00:${it.toString().padStart(2, '0')}] $speaker：样张 $it。"
        }
        val record = HistoryRecord("proof", Sources.AUDIO, "试印", body, 0, 30_000, null, "normal", null, 0)
        val transcript = ConversationTranscript(record, record)
        val content = ConversationContent(listOf(transcript), emptySet(), null, mapOf(record.id to transcript),
            emptyList(), emptySet(), emptySet(), emptyMap(), emptyMap(), emptyMap(), 0)
        val reading = RenderedConversation(content.transcripts, emptyMap(), readableConversation(content.transcripts, emptyMap()), 0)
        val audio = AudioController(lazy { error("No audio access") })
        val edits = TranscriptEdits()
        val hints = EditHints({ -1 }, { _, _ -> })
        val player = TranscriptPlayer(null, 0, {}, {})
        val find = ConversationFind().apply { change("样张 18。") }
        runComposeUiTest {
            lateinit var close: String
            setContent {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) {
                        close = uiStrings().text(R.string.find_close)
                        Column(Modifier.size(340.dp, 440.dp)) {
                            ConversationReading(content, reading, player, null, vault, audio, {}, {}, edits,
                                true, hints, rememberCoroutineScope(), false, null, {}, {}, find)
                        }
                    }
                }
            }
            val raw = hasText("[", substring = true)
            val match = hasText("样张 18。", substring = true) and !hasSetTextAction()
            // Find presents the speaker and time above the sentence. Brackets
            // only occur in the unformatted originals after the bar closes.
            waitUntil(timeoutMillis = 5_000) { onAllNodes(match).fetchSemanticsNodes().isNotEmpty() }
            onNode(match).assertIsDisplayed()
            if (browse) {
                onNode(hasScrollToIndexAction()).performTouchInput { swipeUp(durationMillis = 600) }
                waitForIdle()
            }
            onNodeWithContentDescription(close).performClick()
            if (browse) {
                onAllNodes(raw).onFirst().assertExists()
            } else {
                onAllNodes(raw).assertCountEquals(0)
                onNode(match).assertIsDisplayed()
            }
        }
    }

    @OptIn(ExperimentalTestApi::class)
    private fun checkPointJump(pendingSearch: Boolean) = isolated { vault ->
        val body = (0..29).joinToString("\n") { "[10:00:${it.toString().padStart(2, '0')}] 我：样张 $it。" }
        val record = HistoryRecord("proof", Sources.AUDIO, "试印", body, 0, 30_000, null, "normal", null, 0)
        val transcript = ConversationTranscript(record, record)
        val sources = listOf(listOf(transcript.source(13), transcript.source(14)))
        val summary = ConversationSummary("summary", listOf(record.id), 0, 30_000, "试印", "确认纸张。",
            listOf("检查插图。"), sources)
        val content = ConversationContent(listOf(transcript), emptySet(), summary, mapOf(record.id to transcript),
            sources, emptySet(), emptySet(), emptyMap(), emptyMap(), emptyMap(), 0)
        val reading = RenderedConversation(content.transcripts, emptyMap(), readableConversation(content.transcripts, emptyMap()), 0)
        val ready = mutableStateOf(!pendingSearch)
        val target = if (pendingSearch) ConversationSearchTarget(record.id, "样张 26", 26) else null
        val audio = AudioController(lazy { error("No audio access") })
        val edits = TranscriptEdits()
        val hints = EditHints({ -1 }, { _, _ -> })
        var stops = 0
        val player = TranscriptPlayer("playing", 0, {}, { stops++ })
        runComposeUiTest {
            lateinit var expand: String
            setContent {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) {
                        expand = uiStrings().text(R.string.minor_items_collapsed)
                        Box(Modifier.size(320.dp, 400.dp)) {
                            ConversationReading(content, reading.takeIf { ready.value }, player, target, vault, audio, {}, {}, edits,
                                true, hints, rememberCoroutineScope(), false, null, {}, {})
                        }
                    }
                }
            }
            waitForIdle()
            onNode(hasStateDescription(expand)).performClick()
            val point = onNodeWithText(summary.points.single()).assertHasClickAction().performScrollTo()
            val raw = hasText("[", substring = true)
            onAllNodes(raw).assertCountEquals(0)
            mainClock.autoAdvance = false
            try {
                point.performClick()
                if (pendingSearch) {
                    waitForIdle()
                    mainClock.advanceTimeBy(64)
                    onAllNodes(raw).assertCountEquals(0)
                    assertEquals(0, stops)
                    runOnIdle { ready.value = true }
                }
                // Advancing straight to idle would miss both the flash of the beginning and the late mark.
                for (frame in 1..8) {
                    waitForIdle()
                    mainClock.advanceTimeByFrame()
                    if (onAllNodes(raw).fetchSemanticsNodes().isNotEmpty()) break
                }
                fun line(i: Int) = onNode(raw and hasText("样张 $i。", substring = true)).assertIsDisplayed()
                fun marked(i: Int) = line(i).fetchSemanticsNode().config[SemanticsProperties.Text].single().let { text ->
                    text.spanStyles.any { it.start == 0 && it.end == text.length && it.item.background.alpha == 1f }
                }
                val first = line(13).getUnclippedBoundsInRoot()
                assertTrue(marked(13) && marked(14))
                mainClock.advanceTimeBy(500)
                assertEquals(first, line(13).getUnclippedBoundsInRoot())
                assertTrue(marked(13) && marked(14))
                assertEquals(1, stops)
                mainClock.advanceTimeBy(1_500)
                assertEquals(first, line(13).getUnclippedBoundsInRoot())
                assertTrue(!marked(13) && !marked(14))
            } finally {
                mainClock.autoAdvance = true
            }
        }
    }

    /** Review 2026-12-12 round 2 item 7: a recording opened from a summary point lost the original speaker's name. */
    @Test fun aRecordingReachedFromASummaryPointKeepsTheOriginalSpeakersNameForRestore() = isolated { vault ->
        val opened = transcript(vault, "[10:10:01] 我：Fold the card.\n[10:10:04] 对方 1：Bring the blue paper.")
        val cited = transcript(vault, "[10:20:01] 我：Hang the kite.\n[10:20:04] 对方 1：Use the long string.")
        vault.setParticipantAlias(cited, cited, 1, null, "小海", emptySet())
        val change = vault.correctConversationSpeaker(cited,
            TranscriptLineCorrection(cited, 1, "Use the long string.", "对方 1"), "我")
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        val ids = listOf(opened, cited)
        val summary = ConversationSummary("summary-${UUID.randomUUID()}", ids, 0, 1, "Kites", "Kites and cards.",
            listOf("Use the long string."), listOf(listOf(ConversationPointSource(cited, change, 1))),
            aliasRevisions = vault.summaryAliasRevisions(ids))
        check(vault.saveOwnSummary(summary, requireNotNull(vault.summaryInputRevisions(ids))))

        val content = loadConversationContent(vault, listOf(requireNotNull(vault.get(opened))), 0)
        val reached = requireNotNull(content.sourceTranscripts[cited])
        assertEquals(change, reached.revision.id)
        assertEquals(mapOf(1 to "对方 1"), content.speakerOriginals[cited])
        assertEquals("小海", reached.aliases["1"]?.name)
    }

    @Test fun cutRequiresRegistrationOnThisHubAndDevice() = isolated { vault ->
        fun pair(hub: String, device: String) = vault.pairSyncConnection(JSONObject().put("hub", hub).put("device", device))
        val destination = SyncDestination("fixture-hub", "android-abcdefgh")
        pair(destination.hub, destination.device)
        val root = transcript(vault, "[10:10:01] 我：折纸船。")
        val other = transcript(vault, "[10:10:04] 我：画风筝。")
        val records = listOf(root, other).map { requireNotNull(vault.get(it)) }
        fun eligible() = loadConversationContent(vault, records, vault.changes.value).cutRoots
        vault.applyReceipt(destination, vault.uploadBatch(destination).map { it.first }, emptyMap())
        assertEquals(emptySet<String>(), eligible())
        vault.registeredCut(destination, root, "fixture-manifest")
        assertEquals(setOf(root), eligible())
        vault.saveSyncConnection(null)
        assertEquals(emptySet<String>(), eligible())
        pair(destination.hub, "android-bcdefghi")
        assertEquals(emptySet<String>(), eligible())
        vault.saveSyncConnection(null)
        pair("another-hub", destination.device)
        assertEquals(emptySet<String>(), eligible())
    }

    private fun transcript(vault: Vault, body: String) = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", body,
        sourceRef = "audio:content-${UUID.randomUUID()}", method = "asr")))

    private fun isolated(test: (Vault) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "conversation-content-${UUID.randomUUID()}"
        val root = File(base.noBackupFilesDir, name)
        val prefNames = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = root.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(prefNames::add), mode)
        }
        val vault = Vault(context, Preferences(context).apply { setEnabled(Sources.AUDIO, true) })
        try {
            test(vault)
        } finally {
            vault.close()
            root.deleteRecursively()
            prefNames.forEach(base::deleteSharedPreferences)
        }
    }
}
