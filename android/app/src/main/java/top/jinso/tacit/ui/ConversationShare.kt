package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.TextAction

private fun conversationBlocks(paragraphs: List<ConversationParagraph>, speakerName: (String) -> String) =
    paragraphs.mapNotNull { (line, _, named) ->
        val (speaker, words) = line
        if (words.isBlank()) return@mapNotNull null
        val name = if (named) speaker else speakerName(speaker)
        if (speaker.isBlank()) words else "$name\n$words"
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

internal data class ConversationPreview(val minimal: String, val fromSummary: Boolean, val blocks: List<String>) {
    fun text(whole: Boolean) = if (whole) blocks.joinToString("\n\n") else minimal
}

internal fun conversationPreview(
    summary: String?, paragraphs: List<ConversationParagraph>, speakerName: (String) -> String,
): ConversationPreview? {
    val brief = summary?.trim()?.takeIf(String::isNotEmpty)
    val minimal = brief ?: paragraphs.firstOrNull { it.line.text.isNotBlank() }?.line?.text?.trim() ?: return null
    return ConversationPreview(minimal, brief != null, conversationBlocks(paragraphs, speakerName))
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
    TacitDialog(
        onDismissRequest = dismiss,
        title = { Text(strings.text(R.string.share_preview)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (private) Caption(strings.text(R.string.private_record), color = tacitColors.attention)
                if (preview.blocks.isNotEmpty() && preview.blocks.singleOrNull() != preview.minimal) {
                    TextAction(strings.text(if (whole) minimalLabel else R.string.share_readable_all),
                        { whole = !whole }, color = tacitColors.accent)
                }
                Text(body, Modifier.padding(vertical = 4.dp))
            }
        },
        confirmButton = { TextAction(strings.text(R.string.share), { share(body) }, enabled = enabled, color = tacitColors.accent) },
        dismissButton = { TextAction(strings.text(R.string.cancel), dismiss) },
    )
}
