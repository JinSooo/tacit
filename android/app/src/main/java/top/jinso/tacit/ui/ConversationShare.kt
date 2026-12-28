package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.PrimaryButton
import top.jinso.tacit.ui.components.TextAction

private fun conversationBlocks(
    paragraphs: List<ConversationParagraph>, speakerName: (String) -> String, bylines: MutableList<IntRange>? = null,
): List<String> {
    var offset = 0
    return paragraphs.mapNotNull { (line, _, named) ->
        val (speaker, words) = line
        if (words.isBlank()) return@mapNotNull null
        val name = if (named) speaker else speakerName(speaker)
        val block = if (speaker.isBlank()) words else {
            if (name.isNotEmpty()) bylines?.add(offset until offset + name.length)
            "$name\n$words"
        }
        offset += block.length + 2 // Blocks in a full preview are separated by two newlines.
        block
    }
}

/** The existing explicit whole-conversation copy keeps its header and points. */
internal fun conversationShareText(
    title: String?, dateTime: String, summary: String?, points: List<String>,
    paragraphs: List<ConversationParagraph>, speakerName: (String) -> String,
): String = buildList {
    title?.takeIf(String::isNotBlank)?.let(::add)
    add(dateTime)
    summary?.takeIf(String::isNotBlank)?.let(::add)
    points.filter(String::isNotBlank).takeIf { it.isNotEmpty() }?.let { add(it.joinToString("\n") { point -> "• $point" }) }
    addAll(conversationBlocks(paragraphs, speakerName))
}.joinToString("\n\n")

internal data class ConversationPreview(
    val minimal: String, val fromSummary: Boolean, val blocks: List<String>, val bylines: List<IntRange> = emptyList(),
) {
    fun text(whole: Boolean) = if (whole) blocks.joinToString("\n\n") else minimal
}

internal fun conversationPreview(
    summary: String?, paragraphs: List<ConversationParagraph>, speakerName: (String) -> String,
): ConversationPreview? {
    val brief = summary?.trim()?.takeIf(String::isNotEmpty)
    val minimal = brief ?: paragraphs.firstOrNull { it.line.text.isNotBlank() }?.line?.text?.trim() ?: return null
    val bylines = mutableListOf<IntRange>()
    val blocks = conversationBlocks(paragraphs, speakerName, bylines)
    return ConversationPreview(minimal, brief != null, blocks, bylines)
}

@Composable
internal fun ConversationShareDialog(
    preview: ConversationPreview, private: Boolean, dismiss: () -> Unit, enabled: Boolean = true, share: (String) -> Unit,
) {
    val strings = uiStrings()
    // No conversation content in saved instance state. Starting over always restores the smaller selection.
    var whole by remember(preview) { mutableStateOf(false) }
    val minimalLabel = if (preview.fromSummary) R.string.share_summary_only else R.string.share_first_only
    val body = remember(whole, preview) { preview.text(whole) }
    val byline = SpanStyle(color = tacitColors.ink, fontWeight = FontWeight.SemiBold,
        fontSize = MaterialTheme.typography.bodySmall.fontSize)
    val display = remember(body, whole, byline, preview) {
        buildAnnotatedString {
            append(body)
            if (whole) preview.bylines.forEach { addStyle(byline, it.first, it.last + 1) }
        }
    }
    TacitDialogSurface(dismiss) { inset ->
        BoxWithConstraints {
            // Keep the scope and confirmation in sight. On a very short screen let the entire dialog scroll.
            val compact = maxHeight < 300.dp * LocalDensity.current.fontScale
            val outside = if (compact) Modifier.verticalScroll(rememberScrollState()) else Modifier
            Column(outside.padding(horizontal = inset, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(strings.text(R.string.share_preview), Modifier.semantics { heading() },
                    style = MaterialTheme.typography.titleLarge)
                if (private) Caption(strings.text(R.string.private_record), color = tacitColors.attention)
                if (preview.blocks.isNotEmpty() && preview.blocks.singleOrNull() != preview.minimal) {
                    ConversationChoice(strings.text(minimalLabel), strings.text(R.string.share_readable_all), whole) {
                        whole = !whole
                    }
                }
                key(whole) {
                    val scroll = rememberScrollState()
                    val paper = tacitColors.raised
                    val inside = if (compact) Modifier else Modifier.weight(1f, fill = false)
                        .drawWithContent {
                            drawContent()
                            val h = 18.dp.toPx().coerceAtMost(size.height / 4)
                            if (scroll.canScrollBackward) drawRect(Brush.verticalGradient(listOf(paper, Color.Transparent), endY = h))
                            if (scroll.canScrollForward) drawRect(Brush.verticalGradient(listOf(Color.Transparent, paper), startY = size.height - h))
                        }.verticalScroll(scroll)
                    Text(display, inside.fillMaxWidth(), style = readingTextStyle, color = tacitColors.readingBody)
                }
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End),
                    itemVerticalAlignment = Alignment.CenterVertically) {
                    TextAction(strings.text(R.string.cancel), dismiss)
                    PrimaryButton(strings.text(R.string.share), { share(body) }, enabled = enabled)
                }
            }
        }
    }
}
