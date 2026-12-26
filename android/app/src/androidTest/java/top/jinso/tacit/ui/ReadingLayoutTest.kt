package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.sync.TimelineDayRange
import top.jinso.tacit.sync.TimelineItem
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
            DayActivityStrip(DayActivity(ranges, ranges), day, zone)
        }
        compose.onNodeWithContentDescription(label).assertIsDisplayed().assert(hasStateDescription(value))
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
