package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import top.jinso.tacit.R
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.CopyCheckIcon
import top.jinso.tacit.ui.components.PhIcons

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

    // A paragraph can contain embedded newlines. Only an explicitly supplied
    // byline may become a speaker in the shared reader.
    fun turns(): List<ReaderRow> {
        val ends = bylines.associate { it.first to it.last + 1 }
        var offset = 0
        return blocks.map { block ->
            val end = ends[offset]?.minus(offset)
            offset += block.length + 2
            if (end != null && block.getOrNull(end) == '\n') ReaderRow("turn", block.drop(end + 1), title = block.take(end))
            else ReaderRow("turn", block)
        }
    }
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ConversationShareDialog(
    preview: ConversationPreview, private: Boolean, dismiss: () -> Unit, enabled: Boolean = true,
    copy: ((String) -> Boolean)? = null, share: (String) -> Unit,
) {
    val strings = uiStrings()
    // No conversation content in saved instance state. Starting over always restores the smaller selection.
    var whole by remember(preview) { mutableStateOf(false) }
    val minimalLabel = if (preview.fromSummary) R.string.share_summary_only else R.string.share_first_only
    val body = remember(whole, preview) { preview.text(whole) }
    // Small previews stay one continuous accessibility element. This
    // threshold is independent of the timeline's rendering batch size.
    val longPreview = remember(whole, body) {
        whole && (body.length > 480 || body.count { it == '\n' } >= 16)
    }
    var copied by remember(preview, whole) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            kotlinx.coroutines.delay(Motion.COPY_REVERT_MS)
            copied = false
        }
    }
    TacitSheet(dismiss, rememberModalBottomSheetState(skipPartiallyExpanded = true), readingPage = true) {
        BoxWithConstraints(Modifier.fillMaxWidth().fillMaxHeight(.95f)) {
            // At large accessibility sizes or in landscape let the whole sheet scroll.
            val compact = maxHeight < 330.dp * LocalDensity.current.fontScale
            val narrow = maxWidth < 280.dp * LocalDensity.current.fontScale
            val outside = if (compact) Modifier.verticalScroll(rememberScrollState()) else Modifier.fillMaxSize()
            Column(outside.padding(horizontal = MobileLayout.gutter.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                val title: @Composable () -> Unit = {
                    Text(strings.text(R.string.share_preview), Modifier.semantics { heading() },
                        fontSize = MobileLayout.headingSize.sp, fontWeight = FontWeight.SemiBold)
                }
                val close: @Composable () -> Unit = {
                    PreviewAction(dismiss) { Text(strings.text(R.string.share_preview_done), Modifier.padding(horizontal = 13.dp)) }
                }
                if (narrow) {
                    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp),
                        itemVerticalAlignment = Alignment.CenterVertically) {
                        close()
                        title()
                    }
                } else Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Box(Modifier.align(Alignment.CenterStart)) { close() }
                    title()
                }
                if (private) Caption(strings.text(R.string.private_record), color = tacitColors.attention)
                if (preview.blocks.isNotEmpty() && preview.blocks.singleOrNull() != preview.minimal) {
                    ConversationChoice(strings.text(minimalLabel), strings.text(R.string.share_readable_all), whole) {
                        whole = !whole
                    }
                }
                key(whole) {
                    val plain: @Composable () -> Unit = {
                        val scroll = rememberScrollState()
                        val inside = if (compact) Modifier else Modifier.fillMaxSize().verticalScroll(scroll)
                        val byline = SpanStyle(color = tacitColors.ink, fontWeight = FontWeight.SemiBold,
                            fontSize = MaterialTheme.typography.bodySmall.fontSize)
                        val display = remember(body, byline) {
                            buildAnnotatedString {
                                append(body)
                                if (whole) preview.bylines.forEach { addStyle(byline, it.first, it.last + 1) }
                            }
                        }
                        Text(display, inside.fillMaxWidth(), style = timelineSummaryStyle, color = tacitColors.readingBody)
                    }
                    if (compact) plain()
                    else Box(Modifier.fillMaxWidth().weight(1f)) {
                        if (longPreview) ReaderPreview(remember(preview) { preview.turns() }, fallback = plain)
                        else plain()
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically) {
                    if (copy != null) PreviewAction({ copied = copy(body) }, enabled) {
                        CopyCheckIcon(copied, strings.text(R.string.copy))
                    } else Spacer(Modifier.width(1.dp))
                    PreviewAction({ share(body) }, enabled) {
                        Icon(PhIcons.Send, strings.text(R.string.share), Modifier.size(23.dp))
                    }
                }
            }
        }
    }
}

@Composable
private fun PreviewAction(onClick: () -> Unit, enabled: Boolean = true, content: @Composable () -> Unit) {
    Surface(onClick = onClick, enabled = enabled, shape = CircleShape, color = tacitColors.raised,
        contentColor = if (enabled) tacitColors.accent else tacitColors.faint,
        border = androidx.compose.foundation.BorderStroke(.5.dp, tacitColors.line), shadowElevation = 1.dp) {
        Box(Modifier.sizeIn(minWidth = MobileLayout.control.dp, minHeight = MobileLayout.control.dp),
            contentAlignment = Alignment.Center) { content() }
    }
}
