package top.jinso.tacit.ui

import top.jinso.tacit.R
import top.jinso.tacit.audio.STORED_CONVERSATION_TITLE
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.core.replyRuns
import top.jinso.tacit.core.speakerDisplayName
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.core.localizeTranscriptLines
import android.content.ClipData
import android.content.ClipDescription
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.content.ClipboardManager
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.readableTranscript
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.components.*

internal fun recordTitle(title: String, source: String, strings: UiStrings): String =
    if (source == Sources.AUDIO && title == STORED_CONVERSATION_TITLE) strings.text(R.string.stored_conversation_title) else title

internal val correctionOrder = compareBy<HistoryRecord> { it.start }.thenBy { it.id }

internal fun copyRecordText(context: Context, body: String, sensitive: Boolean) {
    val clip = ClipData.newPlainText(context.getString(R.string.app_name), body)
    if (sensitive && Build.VERSION.SDK_INT >= 33) {
        clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
        }
    }
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
}

/** False when the system refuses the hand-off, for example a conversation too long to pass between apps. */
internal fun shareRecordText(context: Context, body: String): Boolean {
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, body)
    }
    return try {
        context.startActivity(Intent.createChooser(send, null))
        true
    } catch (_: RuntimeException) {
        false
    }
}

@Composable
internal fun RecordDetail(
    record: HistoryRecord, vault: Vault, app: TacitApp, onBack: () -> Unit, notify: (String) -> Unit,
    onSelect: (HistoryRecord) -> Unit, onDelete: (HistoryRecord) -> Unit,
) = key(record.id) {
    val format = uiFormat()
    val strings = uiStrings()
    var deleting by remember { mutableStateOf(false) }
    var raw by rememberSaveable { mutableStateOf(false) }
    val changes by vault.changes.collectAsState()
    val versions by produceState<Pair<HistoryRecord?, List<HistoryRecord>>?>(null, record.id, changes) {
        value = withContext(Dispatchers.IO) {
            vault.get(record.id) to vault.corrections(record.id).sortedWith(correctionOrder)
        }
    }
    val corrected = versions?.second.orEmpty()
    val isPhoneAudio = record.source == Sources.AUDIO
    val isAudio = isPhoneAudio || (record.source == "mac.audio" && format.lang == AppLang.EN)
    val original by produceState<HistoryRecord?>(null, record.corrects, changes) {
        value = record.corrects?.let { withContext(Dispatchers.IO) { vault.get(it) } }
    }
    val latest = corrected.lastOrNull()
    val transcript = if (isPhoneAudio && versions?.first != null && latest == null) {
        val audio = remember(app) { AudioController(app) }
        val audioChanges by audio.changes.collectAsState()
        val loaded by produceState(TranscriptDetail(record.body), record.id, changes, audioChanges) {
            value = withContext(Dispatchers.IO) {
                runCatching { audio.transcriptDetails(mapOf(record.id to record.body)).get().getValue(record.id) }
                    .getOrDefault(TranscriptDetail(record.body))
            }
        }
        loaded to rememberTranscriptPlayer(audio, listOf(loaded), notify)
    } else null
    val relistened = transcript?.first?.takeIf { it.relisten.isNotEmpty() }
    val body = if (relistened != null) readableTranscript(relistened.body, relistened.relisten)
        else recordReadingText(record.body, latest?.body, transcript?.first?.body, isAudio,
        if (hasSpeakerMarkers(record.source)) { text -> localizeTranscriptLines(text, format.lang, strings) } else null)
    val context = LocalContext.current
    val removed = versions != null && versions?.first == null
    if (removed) {
        Column(Modifier.fillMaxSize()) {
            PageBar("", onBack)
            Caption(strings.text(R.string.record_no_content), Modifier.padding(horizontal = 20.dp, vertical = 12.dp))
        }
    } else Column(Modifier.fillMaxSize()) {
        PageBar("", onBack) {
            val copy = latest?.body ?: record.body
            var copied by remember { mutableStateOf(false) }
            LaunchedEffect(copied) { if (copied) { delay(Motion.COPY_REVERT_MS); copied = false } }
            IconButton(enabled = copy.isNotBlank(), onClick = {
                copyRecordText(context, copy, record.sensitivity == "private" || latest?.sensitivity == "private")
                notify(strings.text(R.string.copied))
                copied = true
            }) { CopyCheckIcon(copied, strings.text(R.string.copy)) }
        }
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 12.dp),
        ) {
            DetailInfo(record.source, record.start, record.end, record.sensitivity == "private", includeYear = true)
            DetailTitle(recordTitle(record.title, record.source, strings))
            if (transcript != null && body.isNotBlank()) TranscriptReading(transcript.first, transcript.second)
            else if (body.isNotBlank()) ReadingBody(body, isAudio)
            else Caption(strings.text(R.string.record_no_content))
            Spacer(Modifier.height(12.dp))
            corrected.singleOrNull()?.let { DetailLink(strings.text(R.string.view_correction)) { onSelect(it) } }
            if (body != record.body) {
                DetailLink(if (raw) strings.text(R.string.hide_original) else if (isAudio) strings.text(R.string.view_raw_transcript) else strings.text(R.string.view_original), expanded = raw) { raw = !raw }
                Reveal(raw) { ReadingBody(record.body) }
            }
            original?.let { DetailLink(strings.text(R.string.view_original_record)) { onSelect(it) } }
            if (corrected.size > 1) {
                SectionLabel(strings.text(R.string.later_corrections), Modifier.padding(top = 24.dp))
                corrected.asReversed().forEach { change ->
                    DetailLink(strings.text(R.string.correction_at, format.dateAndClock(change.start))) { onSelect(change) }
                }
            }
            if (record.redactions > 0) Caption(strings.quantity(R.plurals.redactions_count, record.redactions, countLabel(record.redactions)), Modifier.padding(top = 12.dp))
        }
        // No rule above the delete row: the text fades into the paper as it scrolls under it.
        Row(
            Modifier.fillMaxWidth().paperFadeAbove(tacitColors.paper).padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.End,
        ) {
            TextAction(strings.text(R.string.delete), { deleting = true }, color = tacitColors.attention)
        }
    }
    if (deleting && !removed) TacitDialog(
        onDismissRequest = { deleting = false },
        title = { Text(strings.text(R.string.delete_record_title)) },
        text = {
            Text(if (corrected.isEmpty()) strings.text(R.string.delete_irreversible)
                else strings.quantity(R.plurals.delete_record_corrections_message, corrected.size, countLabel(corrected.size)))
        },
        confirmButton = { TextAction(strings.text(R.string.delete), { deleting = false; onDelete(record) }, color = tacitColors.attention) },
        dismissButton = { TextAction(strings.text(R.string.cancel), { deleting = false }) },
    )
}

/** A correction keeps the original's clock and speaker lines, so it reads through the same path as the original. */
internal fun recordReadingText(original: String, correction: String?, rendered: String?, audio: Boolean,
    localize: ((String) -> String)?): String = when {
    audio -> readableTranscript(correction ?: rendered ?: original)
    localize != null -> localize(correction ?: original)
    else -> correction ?: original
}

@Composable
internal fun EmptyState(title: String, message: String, action: (@Composable () -> Unit)? = null) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 40.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, style = MaterialTheme.typography.titleLarge, fontFamily = FontFamily.Serif)
        Text(message, color = tacitColors.muted)
        action?.invoke()
    }
}

@Composable
internal fun DetailInfo(source: String, start: Long, end: Long?, private: Boolean, includeYear: Boolean = false) {
    val format = uiFormat()
    val label = format.detailTimeLabel(start, end, includeYear)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        SourceIcon(source, 20.dp)
        Caption("${format.sourceName(source)} · $label", Modifier.weight(1f, fill = false))
        if (private) PrivacyLock()
    }
}

@Composable
internal fun DetailTitle(title: String, origin: Modifier = Modifier) {
    Text(title, Modifier.padding(top = 12.dp, bottom = 20.dp).then(origin),
        style = MaterialTheme.typography.headlineMedium)
}

@Composable
internal fun ReadingBody(
    body: String, transcript: Boolean = false, searchQuery: String? = null, onLocated: (() -> Unit)? = null,
) {
    SelectionContainer {
        if (!transcript) Text(body, color = tacitColors.readingBody, style = readingTextStyle)
        else Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
            val paragraphs = remember(body) { transcriptParagraphs(body) }
            val highlights = remember(paragraphs, searchQuery) {
                searchQuery?.let { transcriptHighlights(paragraphs, it) }.orEmpty()
            }
            val first = highlights.keys.firstOrNull()
            paragraphs.forEachIndexed { index, (speaker, words) ->
                Column {
                    TranscriptSpeaker(speaker)
                    TranscriptWords(words, matches = highlights[index].orEmpty(), onLocated = onLocated.takeIf { index == first })
                }
            }
        }
    }
}

private val paragraphBreak = Regex("\\r?\\n[ \\t]*\\r?\\n")

internal fun transcriptParagraphs(body: String): List<TranscriptLine> = body.split(paragraphBreak)
    .filter(String::isNotBlank).map { paragraph ->
        val turn = transcriptLine(paragraph)
        if (turn.speaker.isNotEmpty() && turn.speaker.length <= 80 && '\n' !in turn.speaker) turn
        else TranscriptLine("", paragraph)
    }

@Composable
internal fun ReplyBody(text: String) {
    val link = TextLinkStyles(SpanStyle(color = tacitColors.accent))
    val body = remember(text, link) {
        buildAnnotatedString {
            for (run in replyRuns(text)) {
                val style = SpanStyle(
                    fontWeight = if (run.bold) FontWeight.SemiBold else null, fontStyle = if (run.italic) FontStyle.Italic else null,
                    fontFamily = if (run.code) FontFamily.Monospace else null, textDecoration = if (run.strike) TextDecoration.LineThrough else null,
                )
                val words: AnnotatedString.Builder.() -> Unit = { withStyle(style) { append(run.text) } }
                if (run.link == null) words() else withLink(LinkAnnotation.Url(run.link, link), words)
            }
        }
    }
    SelectionContainer { Text(body, color = tacitColors.readingBody, style = readingTextStyle) }
}

@Composable
internal fun TranscriptHeading(showRaw: Boolean, onSwitch: () -> Unit) {
    val strings = uiStrings()
    DisableSelection {
        FlowRow(
            Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                strings.text(if (showRaw) R.string.conversation_original_title else R.string.source_conversation),
                Modifier.padding(end = 12.dp).semantics { heading() },
                style = MaterialTheme.typography.titleMedium, color = tacitColors.ink,
            )
            TextButton(
                onClick = onSwitch, enabled = LocalContentActive.current,
                modifier = Modifier.heightIn(min = 48.dp), contentPadding = PaddingValues(0.dp),
            ) {
                Text(
                    strings.text(if (showRaw) R.string.conversation_show_readable else R.string.conversation_show_original),
                    style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = tacitColors.accent,
                )
            }
        }
    }
}

@Composable
internal fun TranscriptSpeaker(speaker: String, named: Boolean = false) {
    if (speaker.isBlank()) return
    val strings = uiStrings()
    val lang = uiFormat().lang
    DisableSelection {
        Text(if (named) speaker else speakerDisplayName(speaker, lang, strings), style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.Medium, color = if (speaker == SPEAKER_ME) tacitColors.accent else tacitColors.muted)
    }
}

@Composable
internal fun DetailLink(label: String, expanded: Boolean? = null, action: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(onClick = action),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Every one of these opens, switches or expands something, so it reads as a link rather than a note.
        Text(label, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = tacitColors.accent)
        if (expanded != null) ExpandChevron(expanded, tacitColors.accent)
    }
}

@Composable
internal fun EvidenceRow(time: String, text: String, private: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).then(modifier).heightIn(min = 48.dp).padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Caption(time, Modifier.alignByBaseline())
        Text(text, Modifier.weight(1f).alignByBaseline(), color = tacitColors.readingBody, maxLines = 3, overflow = TextOverflow.Ellipsis)
        if (private) PrivacyLock()
    }
}
