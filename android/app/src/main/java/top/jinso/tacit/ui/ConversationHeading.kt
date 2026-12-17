package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.selection.DisableSelection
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.text.BreakIterator
import java.util.Locale
import top.jinso.tacit.R

/** Every detail page opens the same way: the title, then one line saying where and when. */
@Composable
internal fun DetailHeading(title: String, origin: Modifier = Modifier, info: @Composable () -> Unit) {
    DisableSelection {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, origin.semantics { heading() }, style = MaterialTheme.typography.headlineMedium, color = tacitColors.ink)
            info()
        }
    }
}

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
    return if (head.length == text.length) text else "$head…"
}

@Composable
internal fun ConversationOverview(summary: String, pointCount: Int = 0, points: @Composable () -> Unit = {}) {
    val full = remember(summary) { summary.trim() }
    val preview = remember(full) { compactConversationSummary(full) }
    var expanded by rememberSaveable(full, pointCount) { mutableStateOf(false) }
    if (full.isNotEmpty()) ReadingBody(if (expanded) full else preview)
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
            Modifier.heightIn(min = 48.dp).clickable(enabled = LocalContentActive.current, role = Role.Button) {
                expanded = !expanded
            },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            ExpandChevron(expanded, tacitColors.accent)
            Text(label, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = tacitColors.accent)
        }
    }
    if (pointCount > 0) Reveal(expanded) { ActiveScope(expanded) { points() } }
}

/**
 * Switches between the reading version and the transcript as recognized. It stays in neutral ink: the words below
 * are what the page is for. The control looks 36dp tall inside a 48dp touch target.
 */
@Composable
internal fun TranscriptHeading(showRaw: Boolean, onSwitch: () -> Unit) {
    val active = LocalContentActive.current
    val labels = listOf(uiStrings().text(R.string.source_conversation), uiStrings().text(R.string.conversation_original_title))
    val style = MaterialTheme.typography.labelLarge
    val measure = rememberTextMeasurer()
    val width = with(LocalDensity.current) {
        maxOf(80.dp, labels.maxOf { measure.measure(it, style).size.width }.toDp() + 28.dp)
    }
    val colors = tacitColors
    val thumb = if (colors.paper.luminance() < 0.5f) colors.ink.copy(alpha = .14f) else colors.raised
    val shape = MaterialTheme.shapes.small
    DisableSelection {
        // Keep the two targets equally wide. Wrap whole tabs before breaking a word at large font sizes.
        FlowRow(Modifier.selectableGroup().drawBehind {
            val inset = 6.dp.toPx()
            drawRoundRect(colors.fill, Offset(0f, inset), Size(size.width, size.height - 2 * inset), CornerRadius(8.dp.toPx()))
        }) {
            labels.forEachIndexed { index, label ->
                val selected = (index == 1) == showRaw
                Box(
                    Modifier.width(width).heightIn(min = 48.dp)
                        .selectable(selected, enabled = active, role = Role.Tab) { if (!selected) onSwitch() }
                        .padding(horizontal = 2.dp, vertical = 8.dp)
                        .background(if (selected) thumb else Color.Transparent, shape)
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(label, style = style, textAlign = TextAlign.Center, color = if (selected) colors.ink else colors.muted)
                }
            }
        }
    }
}
