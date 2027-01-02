package top.jinso.tacit.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.BreakIterator
import java.util.Locale
import top.jinso.tacit.R

/** Every detail page opens the same way: the title, then one line saying where and when. */
@Composable
internal fun DetailHeading(title: String, modifier: Modifier = Modifier, info: @Composable () -> Unit) {
    DisableSelection {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(title, modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium.copy(fontSize = 21.sp, lineHeight = 28.sp), color = tacitColors.ink)
            info()
        }
    }
}

private val summaryTail = Regex("[A-Za-z][A-Za-z'’-]*(?: [A-Za-z][A-Za-z'’-]*)?[.!?]?")
private val partialWord = Regex(" [A-Za-z'’-]{1,20}")

/** Same compact preview as the Mac. Count characters without splitting emoji or combining marks. */
internal fun compactConversationSummary(text: String): String {
    if (text.length <= 38) return text
    val characters = BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(text) }
    val short = characters.next(38)
    if (short == BreakIterator.DONE || short == text.length) return text
    val end = characters.next(52 - 38)
    val head = if (end == BreakIterator.DONE) text else text.take(end)
    val stop = head.indexOfAny(charArrayOf('。', '！', '？', '!', '?', '\n')).takeIf { it >= 0 } ?: head.indexOf(". ")
    if (stop >= 0) return head.take(stop + 1).trim()
    if (head.length == text.length) return text
    val space = head.lastIndexOf(' ')
    if (space >= 0) {
        if (text.length - space <= 25 && summaryTail.matches(text.substring(space + 1))) return text
        if (text[head.length].isLetter() && partialWord.matches(head.substring(space))) return head.take(space) + "…"
    }
    return head.trim() + "…"
}

@Composable
internal fun ConversationOverview(summary: String, pointCount: Int = 0, points: @Composable () -> Unit = {}) {
    val full = remember(summary) { summary.trim() }
    val preview = remember(full) { compactConversationSummary(full) }
    var expanded by rememberSaveable(full, pointCount) { mutableStateOf(false) }
    // A complete lead stays in place as the rest unfolds. An ellipsized fragment is replaced in full.
    val rest = remember(full) { if (full.startsWith(preview)) full.drop(preview.length) else null }
    val size = if (full != preview && feedbackEnabled) Modifier.animateContentSize(Motion.unfold(expanded)) else Modifier
    if (full.isNotEmpty()) SelectionContainer(size) {
        if (expanded && rest == null) ReadingText(full)
        else ReadingText(preview, style = timelineSummaryStyle, continuation = if (expanded) rest else null)
    }
    if (full == preview && pointCount == 0) return
    val strings = uiStrings()
    val label = when {
        expanded -> strings.text(R.string.transcript_hide_lines)
        pointCount == 0 -> strings.text(R.string.conversation_full_summary)
        else -> strings.quantity(
            if (full == preview) R.plurals.conversation_points else R.plurals.conversation_summary_points,
            pointCount, countLabel(pointCount),
        )
    }
    DisableSelection {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).disclosureState(expanded)
                .clickable(enabled = LocalContentActive.current, role = Role.Button) {
                expanded = !expanded
            }.padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            ExpandChevron(expanded, tacitColors.accent, count = pointCount)
            Text(label, style = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading),
                fontWeight = FontWeight.Medium, color = tacitColors.accent)
        }
    }
    if (pointCount > 0) Reveal(expanded, resize = true) { ActiveScope(expanded) { points() } }
}

/**
 * Switches between the reading version and the transcript as recognized. It stays in neutral ink: the words below
 * are what the page is for. The control looks 36dp tall inside a 48dp touch target.
 */
@Composable
internal fun TranscriptHeading(showRaw: Boolean, onSwitch: () -> Unit) {
    val strings = uiStrings()
    ConversationChoice(strings.text(R.string.source_conversation), strings.text(R.string.conversation_original_title), showRaw, onSwitch)
}

@Composable
internal fun ConversationChoice(first: String, second: String, showSecond: Boolean, onSwitch: () -> Unit) {
    val active = LocalContentActive.current
    val labels = listOf(first, second)
    val style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold)
    val measure = rememberTextMeasurer()
    val width = with(LocalDensity.current) {
        maxOf(80.dp, labels.maxOf { measure.measure(it, style).size.width }.toDp() + 28.dp)
    }
    val colors = tacitColors
    val thumb = if (colors.paper.luminance() < 0.5f) colors.ink.copy(alpha = .14f) else colors.raised
    val thumbPosition = feedbackProgress(showSecond, Motion.enter(), "transcriptThumb")
    DisableSelection {
        // At accessibility sizes allow two full-width targets instead of splitting a word.
        BoxWithConstraints {
            val stacked = width * 2 > maxWidth
            val tabs = Modifier.selectableGroup().drawBehind {
                val inset = 6.dp.toPx()
                val rim = 2.dp.toPx()
                val inside = size.height - 2 * inset
                drawRoundRect(colors.fill, Offset(0f, inset), Size(size.width, inside), CornerRadius(if (stacked) 14.dp.toPx() else inside / 2))
                val dx = if (stacked) 0f else size.width / 2
                val dy = if (stacked) size.height / 2 else 0f
                val fraction = if (layoutDirection == LayoutDirection.Rtl && !stacked) 1f - thumbPosition.value else thumbPosition.value
                drawRoundRect(thumb, Offset(rim + dx * fraction, inset + rim + dy * fraction),
                    Size(size.width - dx - 2 * rim, inside - dy - 2 * rim), CornerRadius(if (stacked) 12.dp.toPx() else inside / 2 - rim))
            }
            val label: @Composable (Int, Modifier) -> Unit = { index, modifier ->
                val selected = (index == 1) == showSecond
                Box(
                    modifier.heightIn(min = 48.dp)
                        .selectable(selected, enabled = active, role = Role.Tab) { if (!selected) onSwitch() }
                        .padding(horizontal = 10.dp, vertical = 12.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(labels[index], style = style, textAlign = TextAlign.Center,
                        color = if (selected) colors.ink else colors.muted)
                }
            }
            if (stacked) {
                Column(tabs.fillMaxWidth().height(IntrinsicSize.Min)) {
                    labels.indices.forEach { label(it, Modifier.weight(1f).fillMaxWidth()) }
                }
            } else {
                Row(tabs.fillMaxWidth()) {
                    labels.indices.forEach { label(it, Modifier.weight(1f)) }
                }
            }
        }
    }
}
