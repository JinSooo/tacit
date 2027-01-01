package top.jinso.tacit.ui

import androidx.compose.foundation.clickable
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import top.jinso.tacit.R
import top.jinso.tacit.media.MediaItem
import top.jinso.tacit.media.MediaState
import top.jinso.tacit.ui.components.Caption

internal data class MediaTarget(val id: String, val query: String = "", val cue: Int? = null)

internal data class MediaHit(val item: MediaItem, val target: MediaTarget, val snippet: ConversationSnippet)

/** One result per import. Prefer a timed match over repeated titles or captions in the same batch. */
internal fun findMedia(
    items: List<MediaItem>, query: String, checkActive: () -> Unit = {},
): List<MediaHit> {
    val phrase = query.trim()
    if (phrase.isEmpty()) return emptyList()
    return items.groupBy { it.batch.groupId }.values.mapNotNull { group ->
        fun match(item: MediaItem, text: String, cue: Int? = null): MediaHit? {
            val at = text.indexOf(phrase, ignoreCase = true)
            if (at < 0) return null
            return MediaHit(item, MediaTarget(item.id, phrase, cue), conversationSnippet(text, at until at + phrase.length))
        }
        for (item in group) {
            checkActive()
            for ((i, cue) in item.cues.withIndex()) {
                if (i % 128 == 0) checkActive()
                match(item, cue.text, i)?.let { return@mapNotNull it }
            }
        }
        val first = group.first()
        group.firstNotNullOfOrNull { match(it, it.fileName) }
            ?: match(first, first.batch.title) ?: match(first, first.batch.body)
    }
}

@Composable
internal fun MediaTimelineRow(files: List<MediaItem>, visible: Boolean, onOpen: () -> Unit) {
    val s = uiStrings()
    val first = files.first()
    val batch = first.batch
    val kind = if (files.size == 1) s.text(first.kind.label) else s.quantity(R.plurals.media_count, files.size, files.size)
    val title = batch.title.ifBlank { if (files.size > 1) kind else first.fileName }
    val caption = if (batch.private) "" else batch.body.ifBlank {
        if (files.size > 1) files.take(3).joinToString(", ") { it.fileName } else first.cues.firstOrNull()?.text.orEmpty()
    }
    TimelineReadingRow(uiFormat().clock(batch.savedAt), null, false, visible,
        Modifier.clickable(role = Role.Button, onClick = onOpen), private = batch.private,
        trailing = if (kind == title) null else { { Caption(kind) } },
    ) { badges ->
        TimelineHeadline(badges) {
            ReadingText(title, color = tacitColors.ink, style = timelineTitleStyle,
                maxLines = timelinePreviewLines(), overflow = TextOverflow.Ellipsis)
        }
        if (caption.isNotBlank()) ReadingText(caption, style = timelineSummaryStyle,
            maxLines = timelinePreviewLines(), overflow = TextOverflow.Ellipsis)
        if (files.any { it.state == MediaState.PROCESSING }) Caption(s.text(R.string.media_processing))
        else if (files.any { it.state == MediaState.FAILED }) Caption(s.text(R.string.media_analysis_failed),
            color = tacitColors.attention)
    }
}
