package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.WindowInfo
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineDayRange
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.SettingsRow
import java.time.LocalDate
import java.time.ZoneId

/** Small window, large text, synthetic rows only. */
class ReadingLayoutTest {
    @get:Rule val compose = createComposeRule()
    private val zone = ZoneId.of("Asia/Taipei")
    private val day = LocalDate.of(2026, 5, 10)
    private val start = day.atTime(14, 5, 3).atZone(zone).toInstant()

    private fun narrow(content: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.8f)) {
                ProvideUiLocalization(zone) {
                    TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) {
                        Column(Modifier.safeDrawingPadding().width(256.dp)) { content() }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun SemanticsNodeInteraction.layout(): TextLayoutResult {
        val results = mutableListOf<TextLayoutResult>()
        performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(results) }
        return results.single()
    }

    @Test fun firstDayMakesRoomForTheTitleWhenOnlyTheWindowGetsShorter() {
        val height = mutableStateOf(700.dp)
        val title = "还没有记录"
        compose.setContent {
            val window = LocalWindowInfo.current
            val density = Density(LocalDensity.current.density, 1f)
            val size = IntSize(window.containerSize.width, with(density) { height.value.roundToPx() })
            val resized = object : WindowInfo by window {
                override val containerSize = size
            }
            CompositionLocalProvider(LocalDensity provides density, LocalWindowInfo provides resized) {
                TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) { FirstDayIntro(title) }
            }
        }
        fun titleTop() = compose.onNodeWithText(title).assertIsDisplayed().getUnclippedBoundsInRoot().top
        val full = titleTop()
        compose.runOnIdle { height.value = 360.dp }
        assertTrue(titleTop() < full)
        compose.runOnIdle { height.value = 700.dp }
        assertEquals(full, titleTop())
    }

    @Test fun shortParagraphsWrapAtAPauseWithoutMovingTheSearchHit() {
        val summary = "先做省级地图包，下载前显示大小。城市级地图包留到下个版本。"
        val line = "那张码头照片我想留整页，右边的雾里还能看见旧浮标。"
        val english = "A short note on the proof copy for the new exhibition."
        val hit = line.indexOf("右边")
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1f)) {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.ULTRAMARINE)) {
                    Column(Modifier.safeDrawingPadding().width(368.dp)) {
                        ReadingBody(summary)
                        TranscriptWords(line, matches = listOf(hit until hit + 2))
                        ReadingBody(english)
                    }
                }
            }
        }
        val body = compose.onNodeWithText(summary).layout()
        val transcript = compose.onNodeWithText(line).layout()
        assertEquals(2, body.lineCount)
        assertEquals(2, transcript.lineCount)
        assertEquals(summary.indexOf("城市级"), body.getLineStart(1))
        assertEquals(hit, transcript.getLineStart(1))
        assertEquals(1, transcript.getLineForOffset(hit))
        val spacing = with(body.layoutInput.density) { readingTextStyle.lineHeight.toPx() }
        assertEquals(spacing, body.lastBaseline - body.firstBaseline, 1f)
        assertEquals(spacing, transcript.lastBaseline - transcript.firstBaseline, 1f)
        val words = transcript.layoutInput.text
        assertEquals(line, words.text)
        assertTrue(words.spanStyles.any { it.start == hit && it.end == hit + 2 })
        val note = compose.onNodeWithText(english).layout()
        assertEquals(2, note.lineCount)
        assertEquals(0, note.getLineForOffset(english.indexOf("copy")))
        assertEquals(1, note.getLineForOffset(english.indexOf("new")))
    }

    @Test fun aPauseMustNotAddALineOrHideTheEndOfAPreview() {
        val preview = "请先校对，标题和页码都需要确认。"
        val oneLine = "核对后，再印。"
        val manual = "核对后，再印。\nOK"
        narrow {
            ReadingText(preview, maxLines = 2, overflow = TextOverflow.Ellipsis)
            ReadingBody(oneLine)
            TranscriptWords(manual)
        }
        val body = compose.onNodeWithText(preview).layout()
        assertEquals(2, body.lineCount)
        assertTrue(body.getLineStart(1) > preview.indexOf('，') + 1)
        assertFalse(body.isLineEllipsized(1))
        assertEquals(preview.length, body.getLineEnd(1))
        assertEquals(1, compose.onNodeWithText(oneLine).layout().lineCount)
        assertEquals(manual.indexOf("OK"), compose.onNodeWithText(manual).layout().getLineStart(1))
    }

    @Test fun aSearchHitIsLegibleOverPlaybackInEachSavedAccent() {
        fun contrast(a: Color, b: Color): Float {
            val first = a.luminance()
            val second = b.luminance()
            return (maxOf(first, second) + .05f) / (minOf(first, second) + .05f)
        }
        for (dark in listOf(true, false)) for (accent in ThemeAccent.entries) {
            val colors = paletteFor(accent, dark)
            val mark = colors.searchMark
            assertTrue("$accent (dark = $dark)", contrast(mark.color, mark.background) >= 4.5f)
            assertTrue(contrast(colors.readingBody, colors.accentContainer) >= 4.5f)
            assertTrue(contrast(colors.muted, colors.raised) >= 4.5f)
        }
    }

    @Test fun aLateMatchIsVisibleInsideTheTwoLineSearchExcerpt() {
        val prefix = "先把展览画册中的标题和说明文字逐一核对，再确认"
        val match = "页码"
        val snippet = ConversationSnippet(prefix + match + "和装订方式。", prefix.length until prefix.length + match.length)
        narrow { SearchExcerpt(snippet) }
        val layout = compose.onNodeWithText(match, substring = true).assertIsDisplayed().layout()
        val words = layout.layoutInput.text
        assertTrue(layout.lineCount <= 2)
        val hit = words.indexOf(match)
        assertTrue(hit >= 0 && hit + match.length <= layout.getLineEnd(layout.lineCount - 1, visibleEnd = true))
        assertTrue(words.spanStyles.any { it.start == hit && it.end == hit + match.length })
    }

    @Test fun theDayNoteFitsOneLineBesideTheArrowsAndStillSpeaksTheFullWeekday() {
        val wednesday = LocalDate.of(2026, 5, 13)
        narrow {
            Column(Modifier.width(60.dp)) {
                TimelineDayNote(wednesday, wednesday.plusDays(1))
                TimelineDayNote(wednesday, wednesday.plusDays(2))
            }
        }
        val yesterday = compose.onNode(hasContentDescription("Yesterday, Wednesday") or hasContentDescription("昨天，星期三"))
        val earlier = compose.onNode(hasContentDescription("Wednesday") or hasContentDescription("星期三"))
        for (note in listOf(yesterday, earlier)) {
            val bounds = note.getUnclippedBoundsInRoot()
            assertTrue(bounds.bottom - bounds.top <= 40.dp)
        }
    }

    @Test fun theFirstDayUsesTheSpaceBesideSearchWhenThereAreNoOtherDates() {
        val today = LocalDate.of(2026, 5, 13)
        lateinit var search: String
        lateinit var previous: String
        lateinit var next: String
        narrow {
            search = uiStrings().text(R.string.search)
            previous = uiStrings().text(R.string.previous_day)
            next = uiStrings().text(R.string.next_day)
            TimelineDateBar(today, today, emptyList(), null, {}, {}, {}, {}, null, null) {}
        }
        compose.onNodeWithContentDescription(previous).assertDoesNotExist()
        compose.onNodeWithContentDescription(next).assertDoesNotExist()
        val note = compose.onNode(hasContentDescription("Today, Wednesday") or hasContentDescription("今天，星期三"))
            .getUnclippedBoundsInRoot()
        val tool = compose.onNodeWithContentDescription(search).getUnclippedBoundsInRoot()
        assertTrue(note.right <= tool.left && note.top < tool.bottom && note.bottom > tool.top)
    }

    @Test fun aTimeRangeWrapsBetweenClocksAndTheDraftDotStaysWithTheStart() {
        val start = "11:05 AM"
        val end = "11:09 AM"
        lateinit var draft: String
        narrow {
            draft = uiStrings().text(R.string.timeline_draft)
            Column(Modifier.width(210.dp)) { ActivityByline(start, end, draft = true) }
        }
        val clock = compose.onNodeWithText("$start–$end", useUnmergedTree = true)
        val range = clock.layout()
        assertFalse(range.hasVisualOverflow)
        assertEquals(2, range.lineCount)
        assertEquals(0, range.getLineForOffset(start.lastIndex))
        assertEquals(1, range.getLineForOffset(start.length + 1))
        val dot = compose.onNodeWithContentDescription(draft, useUnmergedTree = true)
        val bounds = clock.getUnclippedBoundsInRoot()
        assertTrue(dot.getUnclippedBoundsInRoot().bottom < (bounds.top + bounds.bottom) / 2)
    }

    @Test fun aCrossMidnightRangeKeepsBothClocksReadableInANarrowColumn() {
        val from = "11:57 PM"
        val to = "Next day 12:10 AM"
        val text = "$from–$to"
        narrow { Column(Modifier.width(182.dp)) { ActivityByline(from, to, draft = false) } }
        val range = compose.onNodeWithText(text, useUnmergedTree = true).layout()
        assertFalse(range.hasVisualOverflow)
        assertTrue(range.lineCount >= 2)
        for (part in listOf(from, "Next day", "12:10 AM")) {
            val start = text.indexOf(part)
            assertEquals(part, range.getLineForOffset(start), range.getLineForOffset(start + part.lastIndex))
        }
    }

    @Test fun aDetailRangeWrapsBeforeTheClockInsteadOfLeavingPmBehind() {
        val time = "Dec 18, 6:31 PM–6:42 PM"
        narrow { RecordByline("mac.audio", "Conversation", time, "11 min") }
        val result = compose.onNodeWithText(time, useUnmergedTree = true).layout()
        assertFalse(result.hasVisualOverflow)
        assertEquals(time, result.layoutInput.text.text)
        assertEquals(2, result.lineCount)
        assertEquals(1, result.getLineForOffset(time.indexOf("6:31")))
        assertEquals(1, result.getLineForOffset(time.lastIndex))
    }

    @Test fun theRecordingToolbarKeepsFourSeparateTouchTargetsAtLargeType() {
        var clicks = 0
        lateinit var back: String
        lateinit var refine: String
        narrow {
            back = uiStrings().text(R.string.back)
            refine = uiStrings().text(R.string.asr_refine)
            RecordingPageBar({}, { clicks++ }, true) {
                IconButton({}) { Icon(PhIcons.Copy, "copy") }
                IconButton({}) { Icon(PhIcons.Share, "share") }
            }
        }
        val buttons = listOf(back, refine, "copy", "share").map {
            compose.onNodeWithContentDescription(it).assertIsDisplayed()
                .assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)
        }
        for ((left, right) in buttons.zipWithNext()) {
            assertTrue(left.fetchSemanticsNode().touchBoundsInRoot.right <= right.fetchSemanticsNode().touchBoundsInRoot.left)
        }
        buttons[1].performClick()
        compose.runOnIdle { assertEquals(1, clicks) }
    }

    @Test fun aTimelineTitleCanMoveToTheDetailPageFromTheFirstLayout() {
        // The real page transition measures the shared title in a lookahead pass.
        // Reading its baseline before the first placement used to crash this layout.
        val item = TimelineItem("pier", start, "港口图", "桥在南边。",
            listOf("mac.browser"), setOf("mac"), emptySet())
        val selected = mutableStateOf(false)
        compose.setContent {
            ProvideUiLocalization(zone) {
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.ULTRAMARINE)) {
                    CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1f),
                        LocalReduceMotion provides false) {
                        Column(Modifier.safeDrawingPadding().width(352.dp)) {
                            PageStack(if (selected.value) Page(PageKind.TIMELINE, item.id) else Page(PageKind.HOME)) { page ->
                                if (page.kind == PageKind.HOME) {
                                    ProjectedTimelineRow(item, Modifier, visible = true) { selected.value = true }
                                } else {
                                    Column(Modifier.timelineDetailBody()) { TimelineDetailHeading(item) }
                                }
                            }
                        }
                    }
                }
            }
        }
        compose.onNode(hasClickAction() and hasText(item.title)).performClick()
        compose.waitForIdle()
        compose.onNodeWithText(item.title).assertIsDisplayed()
        compose.runOnIdle {
            assertTrue(selected.value)
            selected.value = false
        }
        compose.waitForIdle()
        compose.onNode(hasClickAction() and hasText(item.title) and hasText(item.description)).assertIsDisplayed()
    }

    @Test fun aSharedHeadingAndItsMembersKeepOneTimeMarginAndSeparateActions() {
        val first = TimelineItem("sketch", start, "标出旧码头", "先画出防波堤。",
            listOf("mac.browser", "codex.session"), setOf("mac"), emptySet(), readingGroup = "map")
        val second = first.copy(id = "map", start = start.plusSeconds(60), title = "港口图", description = "桥在南边。")
        val entries = listOf(first, second).map {
            PhoneTimelineEntry.Shared(LocalTimelineItem(day, it), emptyList(), emptySet())
        }
        val groups = readingGroups(entries, day, zone)
        val line = timelineLines(groups, emptySet(), day, zone).single() as TimelineLine.Activity
        var action = ""
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1f)) {
                ProvideUiLocalization(zone) {
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.ULTRAMARINE)) {
                        Column(Modifier.safeDrawingPadding().width(352.dp)) {
                            TimelineActivityRow(line, recorded = null) { action = "expand" }
                            ProjectedTimelineRow(first, Modifier, visible = false, member = true) { action = "open" }
                        }
                    }
                }
            }
        }
        val heading = compose.onNode(hasText(second.title) and hasClickAction())
        val member = compose.onNode(hasText(first.title) and hasClickAction())
        fun left(title: String) = compose.onNodeWithText(title, useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot.left
        assertEquals(left(second.title), left(first.title), 1f)
        assertEquals(left(first.title), left(first.description), 1f)
        assertTrue(left(first.title) > member.fetchSemanticsNode().boundsInRoot.left)
        heading.assertHeightIsAtLeast(48.dp).performClick()
        compose.runOnIdle { assertEquals("expand", action) }
        member.assertHeightIsAtLeast(48.dp).performClick()
        compose.runOnIdle { assertEquals("open", action) }
    }

    @Test fun expandedMembersKeepTheGroupNameForSpeechAndKeepAnyUniqueVisibleText() {
        val title = "展厅导览图"
        val body = "电梯在一层。"
        val first = TimelineItem("first", start, title, body, listOf("mac.browser"), setOf("mac"),
            emptySet(), readingGroup = "guide")
        val entries = listOf(first, first.copy(id = "next", start = start.plusSeconds(60), title = "展厅导览图修订"),
            first.copy(id = "last", start = start.plusSeconds(120), description = "")).map {
            PhoneTimelineEntry.Shared(LocalTimelineItem(day, it), emptyList(), emptySet())
        }
        val groups = readingGroups(entries, day, zone)
        val key = timelineLines(groups, emptySet(), day, zone).single().key
        val members = timelineLines(groups, setOf(key), day, zone).filterIsInstance<TimelineLine.Row>()
        var opened: String? = null
        narrow {
            for (row in members) {
                val item = (row.entry as PhoneTimelineEntry.Shared).segment.item
                ProjectedTimelineRow(item, Modifier, visible = false, member = row.member, usesGroupHeading = row.groupHeadingKey != null) {
                    opened = item.id
                }
            }
        }
        val rendered = SemanticsMatcher.keyIsDefined(SemanticsActions.GetTextLayoutResult)
        // Only the member without a description needs the repeated title on screen.
        compose.onAllNodes(hasText(title) and rendered, useUnmergedTree = true).assertCountEquals(1)
        compose.onNode(hasText("展厅导览图修订") and rendered, useUnmergedTree = true).assertExists()
        compose.onNode(hasText(title) and hasText(body) and hasClickAction()).performClick()
        compose.runOnIdle { assertEquals("first", opened) }
    }

    @Test fun theDraftAndSourcesLeaveTheEntireLineForALongTitle() {
        val title = "核对印刷样张中的插图、页码和说话人姓名，并把两份版本的差异写在校对表里"
        val item = TimelineItem("proof", start, title, "", listOf("mac.browser", "codex.session"),
            setOf("mac"), emptySet(), draft = true)
        var opened = false
        lateinit var time: String
        lateinit var draft: String
        lateinit var source: String
        narrow {
            time = uiFormat().clock(start.toEpochMilli())
            draft = uiStrings().text(R.string.timeline_draft)
            source = uiFormat().sourceName(item.sources.first())
            ProjectedTimelineRow(item, Modifier, visible = false) { opened = true }
        }
        val label = compose.onNodeWithText(title, useUnmergedTree = true).assertIsDisplayed()
        val bounds = label.getUnclippedBoundsInRoot()
        val clock = compose.onNodeWithText(time, useUnmergedTree = true).getUnclippedBoundsInRoot()
        val icon = compose.onNodeWithContentDescription(source, useUnmergedTree = true).getUnclippedBoundsInRoot()
        assertTrue(bounds.top >= maxOf(clock.bottom, icon.bottom) && bounds.left <= clock.left)
        assertFalse(label.layout().hasVisualOverflow)
        compose.onNodeWithContentDescription(draft).assertHasClickAction().performClick()
        assertTrue(opened)
    }

    @Test fun settingsWrapLongValuesBelowTheirHeadingWithoutElision() {
        val model = "sample-speech-model-for-the-museum"
        narrow { SettingsRow("模型", value = model, onClick = {}) }
        val title = compose.onNodeWithText("模型", useUnmergedTree = true).getUnclippedBoundsInRoot()
        val text = compose.onNodeWithText(model, useUnmergedTree = true).assertIsDisplayed()
        assertTrue(text.getUnclippedBoundsInRoot().top >= title.bottom)
        assertFalse(text.layout().hasVisualOverflow)
    }

    @Test fun theStripAnnouncesShortIntervalsToTheSecondAndLeavesEmptyDaysBlank() {
        val ranges = listOf(TimelineDayRange(start, start.plusSeconds(10)))
        lateinit var label: String
        lateinit var value: String
        narrow {
            val format = uiFormat()
            label = uiStrings().text(R.string.timeline_presence)
            value = format.clock(start.toEpochMilli(), true) + "–" + format.clock(start.plusSeconds(10).toEpochMilli(), true)
            DayActivityStrip(DayActivity(emptyList(), emptyList()), day, zone)
            DayActivityStrip(DayActivity(ranges, ranges), day, zone, Modifier.width(168.dp))
        }
        compose.onNodeWithContentDescription(label).assertIsDisplayed().assert(hasStateDescription(value))
        val (from, to) = value.split('–').map { compose.onNodeWithText(it, useUnmergedTree = true) }
        for (clock in listOf(from, to)) {
            val line = clock.layout()
            assertEquals(1, line.lineCount)
            assertEquals(line.layoutInput.text.length, line.getLineEnd(0, visibleEnd = true))
            // The semantic paragraph can span the entire strip. Check the actual glyph run.
            assertTrue(line.getLineRight(0) - line.getLineLeft(0) <= line.size.width)
        }
        val first = from.getUnclippedBoundsInRoot()
        val last = to.getUnclippedBoundsInRoot()
        assertTrue(last.top >= first.bottom && last.right > first.right)
    }

    @Test fun aBusyDayAnnouncesItsExtentWithoutReadingOutEveryClip() {
        val spans = List(300) {
            val at = start.plusSeconds(it * 60L)
            TimelineDayRange(at, at.plusSeconds(8))
        }
        lateinit var label: String
        lateinit var first: String
        lateinit var last: String
        narrow {
            first = uiFormat().clock(start.toEpochMilli())
            last = uiFormat().clock(spans.last().end.toEpochMilli())
            label = uiStrings().text(R.string.timeline_presence)
            DayActivityStrip(DayActivity(spans, spans), day, zone)
        }
        val summary = compose.onNodeWithContentDescription(label).fetchSemanticsNode()
            .config[androidx.compose.ui.semantics.SemanticsProperties.StateDescription]
        assertTrue(summary.contains(first) && summary.contains(last) && summary.contains("300"))
        assertTrue(summary.length < 80)
    }
}
