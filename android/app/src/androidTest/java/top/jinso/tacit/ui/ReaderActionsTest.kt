package top.jinso.tacit.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.ui.geometry.Offset
import top.jinso.tacit.sync.TimelineDayRange
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import java.time.LocalDate
import java.time.ZoneId
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineItem
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

/** Isolated composables. No microphone, device data, real deletion callbacks or service connections. */
class ReaderActionsTest {
    @get:Rule val compose = createComposeRule()

    @Test fun continuationAtLargeTextOpensBothOriginalDaysInOrder() {
        val day = LocalDate.of(2026, 12, 12)
        val zone = ZoneId.systemDefault()
        val midnight = day.atStartOfDay(zone).toInstant()
        fun part(id: String, title: String, offset: Long): PhoneTimelineEntry.Shared {
            val start = midnight.plusSeconds(offset)
            val item = TimelineItem(id, start, title, "核对图例和页码。", listOf("codex.session"),
                setOf("mac"), setOf(id), end = start.plusSeconds(120), activeSeconds = 120.0, threadId = "book")
            return PhoneTimelineEntry.Shared(LocalTimelineItem(start.atZone(zone).toLocalDate(), item), emptyList(), setOf(id))
        }
        val groups = readingGroups(listOf(part("a", "检查图录", -180), part("b", "已送印", 60)), day, zone)
        var open by mutableStateOf(emptySet<String>())
        lateinit var continuation: String
        render {
            continuation = uiStrings().text(R.string.timeline_continued)
            Column(Modifier.safeDrawingPadding().width(315.dp)) {
                timelineLines(groups, open, day, zone).forEach { line ->
                    when (line) {
                        is TimelineLine.Activity -> TimelineActivityRow(line, null) {
                            open = if (line.open) emptySet() else setOf(line.key)
                        }
                        is TimelineLine.Row -> Text((line.entry as PhoneTimelineEntry.Shared).segment.item.title)
                        is TimelineLine.Fold -> error("Unexpected quiet row")
                    }
                }
            }
        }
        compose.onNodeWithText("检查图录").assertDoesNotExist()
        compose.onNodeWithText(continuation).assertIsDisplayed().performClick()
        val first = compose.onNodeWithText("检查图录").assertIsDisplayed().getUnclippedBoundsInRoot()
        val second = compose.onAllNodesWithText("已送印").onLast().assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(first.bottom <= second.top)
        compose.onNodeWithText(continuation).performClick()
        compose.onNodeWithText("检查图录").assertDoesNotExist()
    }

    @Test fun narrowDateBarFiltersWithoutChangingWhichDraftsTheActionOrganizes() {
        val today = LocalDate.of(2026, 12, 13)
        var devices by mutableStateOf(listOf("android"))
        var selected by mutableStateOf<String?>(null)
        var requests = 0
        val action = OrganizeNowAction(OrganizeNowStatus.Ready, 3) { requests++ }
        lateinit var filter: String
        lateinit var all: String
        lateinit var now: String
        lateinit var organizeAll: String
        lateinit var count: String
        lateinit var search: String
        render {
            val strings = uiStrings()
            filter = strings.text(R.string.device_filter)
            all = strings.text(R.string.all_devices)
            now = strings.text(R.string.organize_now)
            organizeAll = strings.text(R.string.organize_all_drafts)
            count = strings.quantity(R.plurals.organize_day_draft_count, 3, countLabel(3))
            search = strings.text(R.string.search)
            Column(Modifier.safeDrawingPadding().padding(start = 20.dp, top = 8.dp).width(292.dp)) {
                TimelineDateBar(today, today, devices, selected, { selected = it }, {}, {}, {}, null, null) {}
                selected?.let { SelectedTimelineDevice(it) { selected = null } }
                OrganizeNowLine(action, filtered = selected != null)
            }
        }
        compose.onNodeWithContentDescription(filter).assertDoesNotExist()
        compose.onNodeWithText(now).assertIsDisplayed()
        devices = listOf("android", "mac")
        val button = compose.onNodeWithContentDescription(filter)
        button.assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp)
        assertTrue(button.getUnclippedBoundsInRoot().right <= compose.onNodeWithContentDescription(search).getUnclippedBoundsInRoot().left)
        button.performClick()
        compose.onNodeWithText("Mac").performClick()
        compose.onNodeWithText(count).assertIsDisplayed()
        compose.onNodeWithText(now).assertDoesNotExist()
        compose.onNodeWithText(organizeAll).assertIsDisplayed().performClick()
        compose.runOnIdle { assertEquals("mac", selected); assertEquals(1, requests) }
        compose.onNodeWithText("Mac").performClick()
        compose.onNodeWithText(now).assertIsDisplayed()
        compose.onNodeWithText(organizeAll).assertDoesNotExist()
        button.performClick()
        compose.onNodeWithText("Mac").performClick()
        button.performClick()
        compose.onNodeWithText(all).performClick()
        compose.onNodeWithText(now).assertIsDisplayed()
        compose.runOnIdle { assertNull(selected) }
    }

    @Test fun changingDaysDoesNotApplyTheIncomingDeviceFilterToTheOutgoingList() {
        val today = LocalDate.of(2026, 12, 13)
        var day by mutableStateOf(today)
        render {
            TimelineDayContent(day, if (day == today) "mac" else null) { date, device ->
                Text("${date.dayOfMonth} ${device ?: "all"}")
            }
        }
        compose.onNodeWithText("13 mac").assertIsDisplayed()
        compose.mainClock.autoAdvance = false
        try {
            compose.runOnIdle { day = today.minusDays(1) }
            compose.waitForIdle()
            compose.mainClock.advanceTimeBy(50)
            compose.onNodeWithText("13 mac").assertExists()
            compose.onNodeWithText("12 all").assertExists()
        } finally {
            compose.mainClock.autoAdvance = true
        }
        compose.onNodeWithText("13 mac").assertDoesNotExist()
    }

    private fun render(restoration: StateRestorationTester? = null, content: @Composable () -> Unit) {
        val screen: @Composable () -> Unit = {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE), content)
                }
            }
        }
        if (restoration == null) compose.setContent(screen) else restoration.setContent(screen)
    }

    @Test fun slowOpenReleasesTheStartingWindowForProgressAndRecovery() {
        var failed by mutableStateOf(false)
        render {
            if (failed) Text("Retry")
            else if (!waitingForFirstContent()) Text("Opening")
        }
        compose.onNodeWithText("Opening").assertIsDisplayed()
        failed = true
        compose.onNodeWithText("Retry").assertIsDisplayed()
    }

    @Test fun theSelectedPeriodAndSyncedWarningReachTheSameConfirmation() {
        val now = 1_800_000_000_000L
        val periods = listOf(15L, 60L, 180L)
        var confirmed: Long? = null
        var dismissed = false
        lateinit var choices: List<String>
        lateinit var warning: String
        lateinit var confirm: String
        render {
            val strings = uiStrings()
            val format = uiFormat()
            choices = periods.map { strings.text(R.string.last_duration, format.durationLabel(it * 60_000)) }
            warning = strings.text(R.string.delete_recent_recordings_connected, format.clock(now - 180 * 60_000).replace(' ', '\u00a0'))
            confirm = strings.text(R.string.delete_permanently)
            RecentRecordingDialog(now, connected = true, onDismiss = { dismissed = true }) { confirmed = it }
        }
        for (choice in choices) {
            compose.onNodeWithText(choice).performScrollTo().assertIsDisplayed().performClick().assertIsSelected()
        }
        compose.onNodeWithText(warning).performScrollTo().assertIsDisplayed()
        assertNull(confirmed)
        compose.onNodeWithText(confirm).performScrollTo().assertIsDisplayed().performClick()
        assertEquals(now - 180 * 60_000, confirmed)
        assertFalse(dismissed)
    }

    @Test fun failedRecentDeletionKeepsTheConfirmedStartUntilCancelled() {
        var now = 1_800_000_000_000L
        val from = now - 60 * 60_000L
        val starts = mutableListOf<Long>()
        lateinit var strings: UiStrings
        lateinit var oneHour: String
        lateinit var warning: String
        render {
            strings = uiStrings()
            oneHour = strings.text(R.string.last_duration, uiFormat().durationLabel(60 * 60_000L))
            warning = strings.text(R.string.delete_recent_recordings_message, uiFormat().clock(from).replace(' ', '\u00a0'))
            Box(Modifier.safeDrawingPadding()) {
                RecentRecordingDeletionButton(connected = false, onOpen = { now }) { start ->
                    starts += start
                    if (starts.size <= 2) {
                        now += 60_000L
                        error("Synthetic partial deletion")
                    }
                }
            }
        }
        compose.waitForIdle()
        fun tap(id: Int) = compose.onNodeWithText(strings.text(id)).performScrollTo().performClick()
        compose.onNodeWithText(strings.text(R.string.delete_recent_recordings)).performClick()
        compose.onNodeWithText(oneHour).performScrollTo().performClick()
        repeat(2) {
            tap(R.string.delete_permanently)
            compose.onNodeWithText(strings.text(R.string.delete_retry)).performScrollTo().assertIsDisplayed()
            compose.onNodeWithText(warning).performScrollTo().assertIsDisplayed()
        }
        compose.runOnIdle { assertEquals(listOf(from, from), starts) }
        tap(R.string.cancel)
        compose.onNodeWithText(strings.text(R.string.delete_recent_recordings)).performClick()
        tap(R.string.delete_permanently)
        compose.onNodeWithText(strings.text(R.string.delete_retry)).assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf(from, from, now - 15 * 60_000L), starts) }
    }

    @Test fun landscapeKeyboardLeavesAnEntireLineAndBothActions() {
        lateinit var save: String
        lateinit var cancel: String
        render {
            save = uiStrings().text(R.string.save)
            cancel = uiStrings().text(R.string.cancel)
            Box(Modifier.requiredSize(568.dp, 96.dp).testTag("landscape")) {
                TranscriptEditorLayout(actions = {
                    TranscriptEditorActions(false, true, {}, {})
                }) { Box(Modifier.fillMaxSize().testTag("text")) }
            }
        }
        val area = compose.onNodeWithTag("landscape").getUnclippedBoundsInRoot()
        val text = compose.onNodeWithTag("text").getUnclippedBoundsInRoot()
        assertEquals(area.top, text.top)
        assertEquals(area.bottom, text.bottom)
        for (label in listOf(cancel, save)) {
            val action = compose.onNodeWithText(label).getUnclippedBoundsInRoot()
            assertTrue(action.left >= text.right && action.right <= area.right)
            assertTrue(action.top >= area.top && action.bottom <= area.bottom)
        }
    }

    @Test fun shortViewportLeavesTheEditorActionsReachableWhileScrolling() {
        var valid by mutableStateOf(false)
        var saved = 0
        var cancelled = 0
        lateinit var save: String
        lateinit var cancel: String
        render {
            save = uiStrings().text(R.string.save)
            cancel = uiStrings().text(R.string.cancel)
            Box(Modifier.size(300.dp, 164.dp)) {
                TranscriptEditorLayout(actions = {
                    TranscriptEditorActions(false, valid, { cancelled++ }, { saved++ })
                }) {
                    LazyColumn { items(32) { Text("Line $it") } }
                }
            }
        }
        compose.onNodeWithText(save).assertIsDisplayed().assertIsNotEnabled()
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(31)
        compose.onNodeWithText(cancel).assertIsDisplayed().performClick()
        valid = true
        compose.onNodeWithText(save).assertIsDisplayed().assertIsEnabled().performClick()
        assertEquals(1, saved)
        assertEquals(1, cancelled)
    }

    // The scope and actions stay outside the text viewport when the screen is tall enough.
    private fun SemanticsNodeInteraction.revealInPreview() = if (isDisplayed()) this else performScrollTo()

    @Test fun aLongSharePreviewKeepsTheScopeAndTheSendButtonInReach() {
        val preview = ConversationPreview("Brief.", true, List(160) { "Line $it." })
        lateinit var all: String
        lateinit var brief: String
        lateinit var cancel: String
        lateinit var confirm: String
        var tall = false
        render {
            val strings = uiStrings()
            all = strings.text(R.string.share_readable_all)
            brief = strings.text(R.string.share_summary_only)
            cancel = strings.text(R.string.share_preview_done)
            confirm = strings.text(R.string.share)
            tall = androidx.compose.ui.platform.LocalConfiguration.current.screenHeightDp >= 720
            ConversationShareDialog(preview, false, {}) { error("Switching the preview must never send it") }
        }
        compose.onNodeWithText(brief).assertIsSelected()
        compose.onNodeWithText(all).revealInPreview().performClick()
        compose.onNodeWithText(all).assertIsSelected()
        if (tall) {
            compose.onNodeWithText(cancel).assertIsDisplayed()
            compose.onNodeWithContentDescription(confirm).assertIsDisplayed()
        } else {
            compose.onNodeWithContentDescription(confirm).revealInPreview().assertIsDisplayed()
        }
        compose.onNodeWithText(brief).revealInPreview().performClick()
        compose.onNodeWithText("Brief.").revealInPreview().assertIsDisplayed()
    }

    @Test fun relayoutMatchesTheNewTitleBeforeItsTapTargetIsShown() {
        var title by mutableStateOf("书架")
        val measured = java.util.concurrent.ConcurrentHashMap<String, Float>()
        var drewNativeRows = false
        render {
            Box(Modifier.safeDrawingPadding().width(280.dp)) {
                val current = title
                val rows = listOf(ReaderRow("entry", current, "08:00"), ReaderRow("entry", "下一段", "08:30"))
                ReaderBlock(rows) { index, height ->
                    if (height == null) SideEffect { drewNativeRows = true }
                    else if (index == 0) SideEffect { measured[current] = height.value }
                    Box(Modifier.size(20.dp, height ?: 48.dp).testTag("row-$index"))
                }
            }
        }
        compose.waitUntil(timeoutMillis = 8_000) { measured.containsKey("书架") }
        val longer = "这个月从图书馆借来的书放在靠窗的书架上，先按归还日期排序。"
        compose.runOnIdle { title = longer }
        compose.waitUntil(timeoutMillis = 8_000) { measured.containsKey(longer) }
        compose.runOnIdle {
            assertFalse("The source icon and title must not reflow after the first paint", drewNativeRows)
            assertTrue(measured.getValue(longer) > measured.getValue("书架"))
        }
        val first = compose.onNodeWithTag("row-0").getUnclippedBoundsInRoot()
        val next = compose.onNodeWithTag("row-1").getUnclippedBoundsInRoot()
        assertEquals(first.bottom.value, next.top.value, 1f)
    }

    @Test fun restoredReaderKeepsTheScrolledBlockAndOpensItsSecondRow() {
        val restore = StateRestorationTester(compose)
        val runs = readerRuns((0 until 100).toList()) { true }
        val expected = runs[7][1]
        var opened: Int? = null
        render(restore) {
            LazyColumn(Modifier.safeDrawingPadding().fillMaxSize().testTag("day")) {
                items(runs.size, key = { runs[it].first() }) { index ->
                    val run = runs[index]
                    ReaderBlock(run.map { ReaderRow("entry", "第 $it 处", "08:05") }) { offset, height ->
                        val id = run[offset]
                        Box(Modifier.fillMaxWidth().height(height ?: 48.dp)
                            .then(if (height == null) Modifier else Modifier.testTag("ready-$id"))
                            .clickable { opened = id })
                    }
                }
            }
        }
        compose.onNodeWithTag("day").performScrollToIndex(7)
        val row = compose.onNodeWithTag("ready-$expected")
        compose.waitUntil(8_000) { row.isDisplayed() }
        restore.emulateSavedInstanceStateRestore()
        compose.waitUntil(8_000) { row.isDisplayed() }
        row.performTouchInput { click() }
        compose.runOnIdle { assertEquals(expected, opened) }
    }

    @Test fun returningToTheLastRowOfATallBlockKeepsItsOffset() {
        val restore = StateRestorationTester(compose)
        lateinit var list: LazyListState
        val rows = List(10) { ReaderRow("entry", "参观卡 $it", "09:00",
            detail = "请把参观卡交到北门，按序号收好，核对后放回原处。") }
        render(restore) {
            list = rememberLazyListState()
            LazyColumn(Modifier.safeDrawingPadding().width(320.dp).height(390.dp), state = list) {
                items(4, key = { "group-$it" }) { group ->
                    ReaderBlock(rows) { index, height ->
                        Box(Modifier.fillMaxWidth().height(height ?: 48.dp)
                            .then(if (height == null) Modifier else Modifier.testTag("row-$group-$index")))
                    }
                }
            }
        }
        val first = compose.onNodeWithTag("row-0-0")
        val last = compose.onNodeWithTag("row-0-9")
        compose.waitUntil(8_000) { first.isDisplayed() }
        val offset = last.fetchSemanticsNode().positionInRoot.y - first.fetchSemanticsNode().positionInRoot.y
        compose.runOnIdle { list.requestScrollToItem(0, offset.toInt()) }
        val before = last.assertIsDisplayed().fetchSemanticsNode().positionInRoot.y
        restore.emulateSavedInstanceStateRestore()
        compose.waitUntil(8_000) { compose.onAllNodesWithTag("row-1-0").fetchSemanticsNodes().isNotEmpty() }
        val after = last.assertIsDisplayed().fetchSemanticsNode().positionInRoot.y
        assertEquals("Lost the reading position inside a multi-line block", before, after, 1f)
    }

    @Test fun restoringAPreviewRequiresChoosingTheWholeConversationAgain() {
        val restore = StateRestorationTester(compose)
        val preview = ConversationPreview("摘要", true, List(120) { "第 $it 段。" })
        var shared: String? = null
        lateinit var all: String
        lateinit var confirm: String
        render(restore) {
            all = uiStrings().text(R.string.share_readable_all)
            confirm = uiStrings().text(R.string.share)
            ConversationShareDialog(preview, false, {}) { shared = it }
        }
        compose.onNodeWithText(all).revealInPreview().performClick().assertIsSelected()
        restore.emulateSavedInstanceStateRestore()
        compose.onNodeWithText(all).assertIsNotSelected()
        compose.runOnIdle { assertNull(shared) }
        compose.onNodeWithContentDescription(confirm).revealInPreview().performClick()
        compose.runOnIdle { assertEquals(preview.minimal, shared) }
    }

    @Test fun virtualPreviewConfirmsEveryParagraphIncludingOffscreenUnicode() {
        val blocks = List(1801) { if (it == 1618) "🧭临时证\n北门" else "第 $it 段。" }
        val preview = ConversationPreview("简短摘要", true, blocks)
        var shared: String? = null
        lateinit var all: String
        lateinit var confirm: String
        render {
            all = uiStrings().text(R.string.share_readable_all)
            confirm = uiStrings().text(R.string.share)
            ConversationShareDialog(preview, false, { error("dismissed") }) { shared = it }
        }
        compose.onNodeWithText(all).revealInPreview().performClick()
        compose.onNodeWithText(all).assertIsSelected()
        compose.runOnIdle { assertNull(shared) }
        compose.onNodeWithContentDescription(confirm).revealInPreview().performClick()
        compose.runOnIdle { assertEquals(blocks.joinToString("\n\n"), shared) }
    }

    @Test fun shareSendsOnlyTheVisibleChoiceAfterConfirmation() {
        // A short exchange remains a single readable block, including line breaks.
        val preview = ConversationPreview("Brief.", true, listOf("Longer original.", "Reply.", "Final line."))
        var shared: String? = null
        lateinit var all: String
        lateinit var confirm: String
        render {
            all = uiStrings().text(R.string.share_readable_all)
            confirm = uiStrings().text(R.string.share)
            ConversationShareDialog(preview, false, { error("dismissed") }) { shared = it }
        }
        compose.onNodeWithText("Brief.").revealInPreview().assertIsDisplayed()
        compose.onNodeWithText(all).revealInPreview().performClick()
        assertNull(shared)
        compose.onNodeWithText("Brief.").assertDoesNotExist()
        compose.onNodeWithText(preview.text(true)).revealInPreview().assertIsDisplayed()
        compose.onNodeWithContentDescription(confirm).revealInPreview().performClick()
        assertEquals(preview.text(true), shared)
    }

    @Test fun shareAndCopyUseTheSameSelectionAndNeverSendWhenChangingScope() {
        lateinit var strings: UiStrings
        val captured = mutableListOf<String>()
        var enabled by mutableStateOf(true)
        val preview = ConversationPreview("摘要", true, List(1801) { "第 $it 段纸月亮 🌙" })
        render {
            strings = uiStrings()
            ConversationShareDialog(preview, false, {}, enabled,
                copy = { captured.add(it); true }) { error("Copy must never share") }
        }
        val button = compose.onNodeWithContentDescription(strings.text(R.string.copy))
        button.revealInPreview().performClick()
        compose.onNodeWithText(strings.text(R.string.share_readable_all)).revealInPreview().performClick()
        compose.runOnIdle { assertEquals(listOf(preview.minimal), captured) }
        button.revealInPreview().performClick()
        compose.runOnIdle {
            assertEquals(preview.text(true), captured.last())
            assertEquals(2, captured.size)
            enabled = false
        }
        button.assertIsNotEnabled()
        compose.onNodeWithContentDescription(strings.text(R.string.share)).assertIsNotEnabled()
    }

    @Test fun findKeepsTheEditorFocusedAndWrapsAcrossTheLastAndFirstMatches() {
        val find = ConversationFind().apply { change("") }
        val reached = mutableListOf<Int>()
        lateinit var strings: UiStrings
        render {
            strings = uiStrings()
            ConversationFindBar(find, if (find.query == "纸") listOf(2, 1700) else emptyList()) { reached.add(it) }
        }
        val field = compose.onNode(hasSetTextAction())
        field.performTextInput("纸")
        field.assertIsFocused()
        compose.onNodeWithContentDescription(strings.text(R.string.find_previous)).performClick()
        compose.onNodeWithContentDescription(strings.text(R.string.find_next)).performClick()
        compose.runOnIdle { assertEquals(listOf(2, 1700, 2), reached) }
        field.performTextClearance()
        compose.onNodeWithContentDescription(strings.text(R.string.find_previous)).assertDoesNotExist()
        compose.onNodeWithContentDescription(strings.text(R.string.find_close)).performClick()
        field.assertDoesNotExist()
    }

    @Test fun aRulerJumpReachesAnInteriorRowOfADistantNativeBlockEvenAfterAnExtraHeaderAppears() {
        val day = LocalDate.of(2026, 11, 12)
        val zone = ZoneId.systemDefault()
        val start = day.atStartOfDay(zone).toInstant().plusSeconds(8 * 3600L)
        val entries = List(100) { n ->
            val time = start.plusSeconds((99L - n) * 60)
            TimelineLine.Row(PhoneTimelineEntry.Local(AudioConversationRow("item-$n", time.toEpochMilli(), emptyList(), false)))
        }
        var extra by mutableStateOf(false)
        val jump = TimelineJump()
        val segments = listOf(TimelineDayRange(start, start.plusSeconds(6_000)))
        lateinit var label: String
        render {
            val list = rememberLazyListState()
            val runs = remember(jump.key) { timelineReaderRuns(entries, jump.key) }
            jump.Land(list, runs, true)
            label = uiStrings().text(R.string.timeline_presence)
            LazyColumn(Modifier.safeDrawingPadding().width(320.dp).height(390.dp), state = list) {
                item("top") { Box(Modifier.height(4.dp)) }
                if (extra) item("optional") { Text("录音") }
                item(TIMELINE_RULER) {
                    DayActivityStrip(DayActivity(segments, segments), day, zone,
                        anchors = timelineAnchors(entries), onJump = jump::select)
                }
                for (run in runs) item(run.first().key) {
                    Column { run.forEach { Text(it.key, Modifier.height(72.dp)) } }
                }
            }
        }
        compose.runOnIdle { extra = true }
        // 99 - 46 = 53, inside a later block until the ruler isolates it.
        compose.onNodeWithContentDescription(label).performSemanticsAction(
            androidx.compose.ui.semantics.SemanticsActions.SetProgress) { it(46f) }
        compose.onNodeWithText(entries[53].key).assertIsDisplayed()
        compose.runOnIdle { assertEquals(entries[53].key, jump.key) }
    }

    @Test fun aShorterBlockAboveTheRulerDestinationKeepsTheSameLanding() {
        val entries = List(80) { n ->
            TimelineLine.Row(PhoneTimelineEntry.Local(AudioConversationRow("stop-$n", n * 60_000L, emptyList(), false)))
        }
        val jump = TimelineJump()
        val target = entries[50].key
        var short by mutableStateOf(false)
        lateinit var list: LazyListState
        render {
            list = rememberLazyListState()
            val runs = remember(jump.key) { timelineReaderRuns(entries, jump.key) }
            jump.Land(list, runs, true)
            LazyColumn(Modifier.safeDrawingPadding().width(320.dp).height(390.dp).testTag("landing"), state = list) {
                item(TIMELINE_RULER) { Text("时间") }
                items(runs.size, key = { runs[it].first().key }) { i ->
                    val above = runs.getOrNull(i + 1)?.first()?.key == target
                    Box(Modifier.fillMaxWidth().height(if (above && !short) 340.dp else 110.dp))
                }
            }
        }
        fun checkLanding() {
            val view = list.layoutInfo
            val item = view.visibleItemsInfo.singleOrNull { it.key == target }
            assertNotNull("Lost the selected entry when the estimated height decreased", item)
            assertEquals(view.viewportSize.height * MobileLayout.anchorPercent / 100f, item!!.offset.toFloat(), 2f)
        }
        compose.runOnIdle { jump.select(target) }
        compose.runOnIdle {
            checkLanding()
            short = true
        }
        compose.runOnIdle { checkLanding() }

        // An intentional drag during the flash takes ownership immediately.
        val viewport = compose.onNodeWithTag("landing")
        viewport.performTouchInput {
            down(center)
            moveBy(Offset(0f, -height * .16f))
        }
        compose.runOnIdle { assertTrue(list.isScrollInProgress) }
        viewport.performTouchInput {
            advanceEventTime(180)
            up()
        }
        compose.runOnIdle {
            val view = list.layoutInfo
            val item = view.visibleItemsInfo.single { it.key == target }
            assertTrue(item.offset < view.viewportSize.height * MobileLayout.anchorPercent / 100f - 20)
        }
    }

    @Test fun anUnmeasuredBlockAboveTheRulerDestinationCannotPushItOutOfView() {
        val entries = List(80) { n ->
            TimelineLine.Row(PhoneTimelineEntry.Local(AudioConversationRow("stop-$n", n * 60_000L, emptyList(), false)))
        }
        val jump = TimelineJump()
        val target = entries[50].key
        lateinit var list: LazyListState
        render {
            list = rememberLazyListState()
            val runs = remember(jump.key) { timelineReaderRuns(entries, jump.key) }
            jump.Land(list, runs, true)
            LazyColumn(Modifier.safeDrawingPadding().width(320.dp).height(390.dp), state = list) {
                item(TIMELINE_RULER) { Text("时间") }
                items(runs.size, key = { runs[it].first().key }) { i ->
                    val run = runs[i]
                    val rows = run.map { ReaderRow("entry", "路线", "09:00", detail = "请到北门登记，走过小桥后向东转。") }
                    ReaderBlock(rows) { index, height ->
                        Box(Modifier.fillMaxWidth().height(height ?: 48.dp)
                            .then(if (height == null) Modifier else Modifier.testTag(run[index].key)))
                    }
                }
            }
        }
        compose.waitUntil(8_000) { compose.onNodeWithTag(entries[0].key).isDisplayed() }
        compose.runOnIdle { jump.select(target) }
        compose.waitUntil(8_000) { compose.onNodeWithTag(target).isDisplayed() }
        compose.waitForIdle()
        compose.onNodeWithTag(target).assertIsDisplayed()
        compose.runOnIdle {
            val view = list.layoutInfo
            val item = view.visibleItemsInfo.single { it.key == target }
            assertEquals(view.viewportSize.height * MobileLayout.anchorPercent / 100f, item.offset.toFloat(), 2f)
        }
    }

    @Test fun accessibleRulerStepsReachBothRowsThatStartAtTheSameTime() {
        val zone = ZoneId.of("UTC")
        val day = LocalDate.of(2027, 1, 2)
        val start = day.atStartOfDay(zone).toInstant().plusSeconds(3_600)
        val marks = listOf(TimelineMark("later", start.plusSeconds(180)),
            TimelineMark("first", start.plusSeconds(90)), TimelineMark("second", start.plusSeconds(90)),
            TimelineMark("earlier", start))
        val visited = mutableListOf<String>()
        lateinit var label: String
        render {
            label = uiStrings().text(R.string.timeline_presence)
            DayActivityStrip(DayActivity(emptyList(), emptyList()), day, zone,
                anchors = marks, onJump = { visited.add(it) })
        }
        for (step in listOf(2f, 1f, 0f)) {
            compose.onNodeWithContentDescription(label)
                .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.SetProgress) { it(step) }
        }
        compose.runOnIdle { assertEquals(listOf("first", "second", "earlier"), visited) }
    }

    @Test fun aHorizontalRulerDragSelectsOnReleaseAndMovingAwayCancels() {
        val day = LocalDate.of(2026, 11, 12)
        val zone = ZoneId.systemDefault()
        val start = day.atStartOfDay(zone).toInstant().plusSeconds(3_600)
        val intervals = listOf(TimelineDayRange(start, start.plusSeconds(180)))
        val selected = mutableListOf<String>()
        lateinit var label: String
        render {
            label = uiStrings().text(R.string.timeline_presence)
            Box(Modifier.safeDrawingPadding().padding(top = 90.dp)) {
                DayActivityStrip(DayActivity(intervals, intervals), day, zone,
                    anchors = listOf(TimelineMark("left", start), TimelineMark("right", start.plusSeconds(175)))) {
                    selected.add(it)
                }
            }
        }
        val ruler = compose.onNodeWithContentDescription(label)
        ruler.performTouchInput { swipe(centerLeft, centerRight - Offset(2f, 0f)) }
        compose.runOnIdle { assertEquals(listOf("right"), selected) }
        ruler.performTouchInput {
            down(center)
            moveTo(centerLeft)
            moveTo(centerLeft + Offset(0f, height.toFloat() * 4))
            up()
        }
        compose.runOnIdle { assertEquals(listOf("right"), selected) }
        ruler.performTouchInput { click(centerLeft + Offset(2f, 0f)) }
        compose.runOnIdle { assertEquals(listOf("right", "left"), selected) }
    }
}
