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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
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

@Composable
internal fun ConversationHeading(title: String, origin: Modifier = Modifier, info: @Composable () -> Unit) {
    DisableSelection {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, origin.semantics { heading() }, style = MaterialTheme.typography.headlineMedium, color = tacitColors.ink)
            info()
        }
    }
    Spacer(Modifier.height(20.dp))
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

@Composable
internal fun TranscriptHeading(showRaw: Boolean, onSwitch: () -> Unit) {
    val shape = MaterialTheme.shapes.small
    val active = LocalContentActive.current
    val labels = listOf(uiStrings().text(R.string.source_conversation), uiStrings().text(R.string.conversation_original_title))
    val style = MaterialTheme.typography.labelLarge
    val measure = rememberTextMeasurer()
    val width = with(LocalDensity.current) {
        maxOf(96.dp, labels.maxOf { measure.measure(it, style).size.width }.toDp() + 20.dp)
    }
    DisableSelection {
        // Keep the two targets equally wide. Wrap whole tabs before breaking a word at large font sizes.
        FlowRow(Modifier.selectableGroup().clip(shape).background(tacitColors.fill)) {
            labels.forEachIndexed { index, label ->
                val selected = (index == 1) == showRaw
                Box(
                    Modifier.width(width).heightIn(min = 48.dp).clip(shape)
                        .background(if (selected) tacitColors.accent else Color.Transparent)
                        .selectable(selected, enabled = active, role = Role.Tab) { if (!selected) onSwitch() }
                        .padding(horizontal = 8.dp, vertical = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(label, style = style, textAlign = TextAlign.Center,
                        color = if (selected) tacitColors.onAccent else tacitColors.ink)
                }
            }
        }
    }
}
