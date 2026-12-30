package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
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

    private fun render(content: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE), content)
                }
            }
        }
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
            cancel = strings.text(R.string.cancel)
            confirm = strings.text(R.string.share)
            tall = androidx.compose.ui.platform.LocalConfiguration.current.screenHeightDp >= 720
            ConversationShareDialog(preview, false, {}) { error("Switching the preview must never send it") }
        }
        compose.onNodeWithText(brief).assertIsSelected()
        compose.onNodeWithText(all).revealInPreview().performClick()
        compose.onNodeWithText(all).assertIsSelected()
        if (tall) {
            compose.onNodeWithText(cancel).assertIsDisplayed()
            compose.onNodeWithText(confirm).assertIsDisplayed()
        } else {
            compose.onNodeWithText(confirm).revealInPreview().assertIsDisplayed()
        }
        compose.onNodeWithText(brief).revealInPreview().performClick()
        compose.onNodeWithText("Brief.").revealInPreview().assertIsDisplayed()
    }

    @Test fun shareSendsOnlyTheVisibleChoiceAfterConfirmation() {
        val preview = ConversationPreview("Brief.", true, listOf("Longer original.", "Final line."))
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
        compose.onNodeWithText(confirm).revealInPreview().performClick()
        assertEquals(preview.text(true), shared)
    }
}
