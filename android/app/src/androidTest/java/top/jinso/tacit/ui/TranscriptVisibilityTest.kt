package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.RetainedUtterance
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.editableTranscriptLine
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.TimelineOriginal
import java.time.Instant

class TranscriptVisibilityTest {
    @get:Rule val compose = createComposeRule()

    @Test fun syncedConversationKeepsItsClocksAndOriginalAccessibleAtLargeTextSizes() {
        val first = "摄影展明早开门。"
        val summary = first + "志愿者会提前到场准备路线图和展览手册，开门后还要检查入口处的指示牌。"
        val at = Instant.parse("2030-03-05T01:00:00Z")
        val record = TimelineOriginal("source", "mac.audio", "展厅", "[09:00:05] 我：嗯。\n[09:00:12] 我：先清点展品。", at)
        val item = TimelineItem("event", at.minusSeconds(600), "摄影展布置", summary, listOf("mac.screen", record.source),
            setOf("mac"), setOf("screen", record.id), end = at.plusSeconds(60), activeSeconds = 660.0)
        lateinit var spokenTime: String
        lateinit var eventTime: String
        lateinit var conversation: String
        lateinit var transcript: String
        lateinit var expand: String
        lateinit var play: String
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.6f)) {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.JADE)) {
                        val strings = uiStrings()
                        conversation = strings.text(R.string.source_conversation)
                        val format = uiFormat()
                        spokenTime = format.transcriptClock("09:00:12")
                        eventTime = format.dateAndClock(item.start.toEpochMilli(), year = true) + "–" + format.clock(item.end!!.toEpochMilli())
                        transcript = strings.text(R.string.conversation_original_title)
                        expand = strings.text(R.string.conversation_full_summary)
                        play = strings.text(R.string.transcript_play_audio)
                        Column(Modifier.width(280.dp).verticalScroll(rememberScrollState())) {
                            TimelineDetailHeading(item)
                            OriginalRecord(record, Modifier)
                        }
                    }
                }
            }
        }
        compose.onNodeWithText(eventTime).assertIsDisplayed()
        compose.onNodeWithText(first).assertIsDisplayed()
        compose.onNodeWithText(expand).performClick()
        compose.onNodeWithText(summary).assertIsDisplayed()
        compose.onNodeWithText(conversation).assertIsSelected()
        compose.onNodeWithText(spokenTime).performScrollTo().assertIsDisplayed()
        compose.onNodeWithContentDescription(play).assertDoesNotExist()
        compose.onNodeWithText(transcript).performScrollTo().performClick().assertIsSelected()
        compose.onNodeWithText("[$spokenTime]", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(conversation).performScrollTo().performClick().assertIsSelected()
        compose.onNodeWithText("先清点展品。").assertExists()
    }

    // 2026-12-17 (user report): the same source, time and sentence used to appear two or three times on this page.
    @Test fun aShortSyncedRecordingOpensStraightOntoItsWords() {
        val at = Instant.parse("2030-03-05T01:00:00Z")
        val words = "钥匙放哪儿了？"
        val record = TimelineOriginal("source", "mac.audio", "对话 · 09:00–09:01 · 我", "[09:00:05] 我：$words", at, end = at.plusSeconds(60))
        lateinit var transcript: String
        lateinit var range: String
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.JADE)) {
                    transcript = uiStrings().text(R.string.conversation_original_title)
                    val format = uiFormat()
                    range = format.clock(at.toEpochMilli()) + "–" + format.clock(record.end!!.toEpochMilli())
                    val item = TimelineItem("event", at, "一场对话", words, listOf(record.source),
                        setOf("mac"), setOf(record.id), draft = true, end = record.end, activeSeconds = 60.0)
                    val blocks = originalBlocks(listOf(record))
                    val headed = headingBlock(item, blocks, false)
                    Column {
                        TimelineDetailHeading(item, headed, described = !repeatsOriginals(item, blocks))
                        OriginalBlockView(blocks.single(), Modifier, source = blocks.single() != headed)
                    }
                }
            }
        }
        compose.onAllNodesWithText(words).assertCountEquals(1)
        compose.onAllNodesWithText(range, substring = true).assertCountEquals(1)
        compose.onNodeWithText(transcript).assertDoesNotExist()
    }

    @Test fun mergedSpeechShowsHowToListenAndOnlyPlaysTheRetainedLine() {
        val clip = TranscriptAudio("record", "clip", 1, 16000, 32000)
        val detail = TranscriptDetail(
            "[09:00:05] 我：图书馆已经开门了。\n[09:00:11] 我：我们先去借书。",
            mapOf(0 to RetainedUtterance(clip.copy(utterance = 0, startSample = 0, endSample = 16000), 10L),
                1 to RetainedUtterance(clip, null)),
        )
        var playing by mutableStateOf<TranscriptAudio?>(null)
        lateinit var expand: String
        lateinit var collapse: String
        lateinit var play: String
        lateinit var spokenTime: String
        lateinit var stop: String
        compose.setContent {
            ProvideUiLocalization {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    val strings = uiStrings()
                    spokenTime = uiFormat().transcriptClock("09:00:11")
                    expand = strings.text(R.string.transcript_show_lines)
                    collapse = strings.text(R.string.transcript_hide_lines)
                    play = strings.text(R.string.transcript_play_audio)
                    stop = strings.text(R.string.transcript_stop_audio)
                    TranscriptReading(detail, TranscriptPlayer(playing?.key, 10L, { playing = it }, { playing = null }))
                }
            }
        }
        compose.onNodeWithText(expand).assertIsDisplayed().performClick()
        compose.onNodeWithContentDescription(play).assertIsDisplayed().assert(hasText(spokenTime)).performClick()
        compose.onNodeWithContentDescription(stop).assertIsDisplayed()
        assertEquals(clip, playing)
        compose.onNodeWithText(collapse).performClick()
        compose.onNodeWithText(expand).assertIsDisplayed()
        assertEquals(null, playing)
    }

    @Test fun theFirstMatchLeavesTheTitleIntactAndALaterMatchStillScrolls() {
        var target by mutableIntStateOf(1)
        var fullyVisible: Boolean? = null
        compose.setContent {
            val state = rememberLazyListState()
            LazyColumn(Modifier.size(260.dp, 400.dp).testTag("reading"), state = state) {
                item { Box(Modifier.height(160.dp).width(240.dp).testTag("title")) }
                items(24) { i -> Box(Modifier.size(240.dp, 64.dp).testTag("turn${i + 1}")) }
            }
            LaunchedEffect(target) { fullyVisible = state.prepareTranscriptMatch(target) }
        }
        compose.waitForIdle()
        val viewport = compose.onNodeWithTag("reading").getUnclippedBoundsInRoot()
        val title = compose.onNodeWithTag("title").getUnclippedBoundsInRoot()
        assertEquals(viewport.top, title.top)
        assertEquals(true, fullyVisible)
        compose.runOnIdle { target = 19 }
        compose.waitForIdle()
        val later = compose.onNodeWithTag("turn19").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(later.top > viewport.top && later.bottom <= viewport.bottom)
        assertEquals(false, fullyVisible)
    }

    @Test fun wrappingAtTheBottomRevealsTheWholeFieldAboveTheEditingBar() {
        val line = editableTranscriptLine("对方 1：六点见")
        var draft by mutableStateOf(ConversationLineDraft("sample", TranscriptLineCorrection("v1", 0, line.text), line.text))
        var saved: String? = null
        var height by mutableStateOf(324.dp)
        lateinit var save: String
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.25f)) {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        save = uiStrings().text(R.string.save)
                        Box(Modifier.size(300.dp, height).testTag("viewport")) {
                            TranscriptEditorLayout(actions = {
                                TranscriptEditorActions(false, draft.canSave(line), {}, { saved = draft.input })
                            }) { viewportHeight ->
                                LazyColumn {
                                    item { Spacer(Modifier.height(148.dp)) }
                                    item {
                                        ConversationInlineEditor(draft, line, busy = false, error = false, viewportHeight = viewportHeight,
                                            onChange = { draft = draft.copy(input = it) }, onSave = { saved = draft.input })
                                    }
                                    item { Spacer(Modifier.height(240.dp)) }
                                }
                            }
                        }
                    }
                }
            }
        }
        val field = compose.onNode(hasSetTextAction())
        val action = compose.onNodeWithText(save)
        action.assertIsNotEnabled()
        val replacement = "我们改到七点在图书馆门口见。".repeat(8)
        field.assertIsFocused().performTextReplacement(replacement)
        for (available in listOf(324.dp, 132.dp, 324.dp)) {
            height = available
            compose.waitForIdle()
            val rect = field.assertIsFocused().getUnclippedBoundsInRoot()
            val viewport = compose.onNodeWithTag("viewport").getUnclippedBoundsInRoot()
            val saveArea = action.getUnclippedBoundsInRoot()
            assertTrue(rect.top >= viewport.top)
            assertTrue(rect.bottom <= saveArea.top)
            assertTrue(saveArea.bottom <= viewport.bottom)
        }
        action.assertIsDisplayed().assertIsEnabled().performClick()
        assertEquals(replacement, saved)
    }
}
