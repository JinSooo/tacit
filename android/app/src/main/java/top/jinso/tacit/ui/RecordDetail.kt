package top.jinso.tacit.ui

import top.jinso.tacit.R
import top.jinso.tacit.audio.STORED_CONVERSATION_TITLE
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.core.replyRuns
import top.jinso.tacit.core.speakerDisplayName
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
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.Role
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
import top.jinso.tacit.core.readableTranscript
import top.jinso.tacit.data.DeletionImpact
import top.jinso.tacit.data.ReviewedRecordDeletion
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.*

internal fun recordTitle(title: String, source: String, strings: UiStrings): String =
    if ((source == Sources.AUDIO || source == "watch.audio") && title == STORED_CONVERSATION_TITLE)
        strings.text(R.string.stored_conversation_title) else title

internal val correctionOrder = compareBy<HistoryRecord> { it.start }.thenBy { it.id }

internal fun DeletionImpact.details(strings: UiStrings) = buildList {
    val count = corrections.size
    if (count > 0) add(strings.quantity(R.plurals.delete_record_corrections_message, count, countLabel(count)))
    if (computer != null) add(strings.text(R.string.delete_record_connected))
}

internal fun recordDeletionMessage(source: String, impact: DeletionImpact, strings: UiStrings): String {
    val message = when (source) {
        Sources.AUDIO -> R.string.delete_record_audio
        Sources.CORRECTION -> R.string.delete_record_correction
        else -> R.string.delete_irreversible
    }
    return (listOf(strings.text(message)) + impact.details(strings)).joinToString("\n")
}

internal fun copyRecordText(context: Context, body: String, sensitive: Boolean) {
    val clip = recordTextClip(context, body, sensitive)
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
}

internal fun recordTextClip(context: Context, body: String, sensitive: Boolean): ClipData {
    val clip = ClipData.newPlainText(context.getString(R.string.app_name), body)
    if (sensitive && Build.VERSION.SDK_INT >= 33) {
        clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
        }
    }
    return clip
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
    onSelect: (HistoryRecord) -> Unit, onDelete: (ReviewedRecordDeletion) -> Unit,
    onOpenMedia: ((MediaTarget) -> Unit)? = null,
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
    val isAudio = isConversation(record.source)
    val original by produceState<HistoryRecord?>(null, record.corrects, changes) {
        value = record.corrects?.let { withContext(Dispatchers.IO) { vault.get(it) } }
    }
    val latest = corrected.lastOrNull()
    val transcript = if (isPhoneAudio && versions?.first != null && latest == null) {
        val audio = remember(app) { AudioController(app) }
        val audioChanges by audio.changes.collectAsState()
        val loaded by produceState<TranscriptDetail?>(null, record.id, changes, audioChanges) {
            value = withContext(Dispatchers.IO) {
                runCatching { audio.transcriptDetails(mapOf(record.id to record.body)).get().getValue(record.id) }
                    .getOrDefault(TranscriptDetail(record.body))
            }
        }
        // Keep showing text while the local ledger loads. An unresolved local
        // lookup must not briefly present a network action instead of local playback.
        val detail = loaded ?: TranscriptDetail(record.body)
        detail to rememberTranscriptPlayer(audio, listOf(detail), notify, app,
            if (loaded == null) emptyList() else listOf(record))
    } else null
    val relistened = transcript?.first?.takeIf { it.relisten.isNotEmpty() }
    val body = if (relistened != null) readableTranscript(relistened.body, relistened.relisten)
        else recordReadingText(record.body, latest?.body, transcript?.first?.body, isAudio,
        if (hasSpeakerMarkers(record.source)) { text -> localizeTranscriptLines(text, format.lang, strings) } else null)
    val reading = remember(isAudio, transcript?.first, latest?.body, record.body) {
        if (isAudio) transcript?.first ?: TranscriptDetail(latest?.body ?: record.body) else null
    }
    // The original is worth a switch only when it says something the reading version does not.
    val hasOriginal = remember(reading, latest) {
        reading != null && (latest != null || readingDropsWords(listOf(record.body), reading.readingTexts()))
    }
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
            val title = recordTitle(record.title, record.source, strings)
            DetailHeading(title) {
                DetailInfo(record.source, record.start, record.end, record.sensitivity == "private", title)
            }
            Spacer(Modifier.height(20.dp))
            if (hasOriginal) {
                TranscriptHeading(raw) {
                    transcript?.second?.stop?.invoke()
                    raw = !raw
                }
                Spacer(Modifier.height(12.dp))
            }
            val ink = if (hasOriginal) Modifier.transcriptInk(raw) else Modifier
            Column(ink) {
                when {
                    hasOriginal && raw -> SelectionContainer {
                        ReadingText(transcriptWithClocks(AnnotatedString(format.transcriptTimes(record.body))))
                    }
                    body.isBlank() -> Caption(strings.text(R.string.record_no_content))
                    reading != null -> TranscriptReading(reading, transcript?.second, record.takeIf { transcript != null })
                    else -> ReadingBody(body)
                }
            }
            Spacer(Modifier.height(12.dp))
            corrected.singleOrNull()?.let { DetailLink(strings.text(R.string.view_correction)) { onSelect(it) } }
            if (!isAudio && body != record.body) {
                DetailLink(strings.text(if (raw) R.string.hide_original else R.string.view_original), expanded = raw) { raw = !raw }
                Reveal(raw) { ReadingBody(record.body) }
            }
            if (onOpenMedia != null && versions?.first != null) {
                RelatedMediaLinks(app, listOf(record.corrects ?: record.id),
                    record.sensitivity == "private" || latest?.sensitivity == "private", onOpenMedia)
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
    if (deleting && !removed) {
        val syncVersion by vault.syncChanges.collectAsState()
        var retry by remember { mutableIntStateOf(0) }
        var confirmed by remember { mutableStateOf<DeletionImpact?>(null) }
        var changed by remember { mutableStateOf(false) }
        val preview = key(changes, syncVersion, retry) {
            rememberLibraryRead(vault, record.id) { vault.deletionImpact(setOf(record.id)) }
        }.value
        val impact = preview?.getOrNull()
        // An upload can enter the sending state before its receipt notifies the UI.
        LaunchedEffect(preview, retry) {
            val expected = confirmed ?: return@LaunchedEffect
            if (preview == null || !deleting) return@LaunchedEffect
            confirmed = null
            if (impact == expected) {
                deleting = false
                onDelete(ReviewedRecordDeletion(record.id, record.source, expected))
            } else changed = impact != null
        }
        TacitDialog(
            onDismissRequest = { deleting = false },
            title = { Text(strings.text(R.string.delete_record_title)) },
            text = {
                when {
                    impact != null -> Text(
                        listOfNotNull(strings.text(R.string.delete_record_changed).takeIf { changed },
                            recordDeletionMessage(record.source, impact, strings)).joinToString("\n")
                    )
                    preview?.isFailure == true -> ReadRetryRow(strings.text(R.string.operation_failed), {
                        app.recentOperations.record(DiagnosticButton.RETRY)
                        retry++
                    })
                    else -> ProgressLine()
                }
            },
            confirmButton = {
                TextAction(strings.text(R.string.delete), { confirmed = impact; retry++ },
                    enabled = impact != null && confirmed == null, color = tacitColors.attention)
            },
            dismissButton = { TextAction(strings.text(R.string.cancel), { deleting = false }) },
        )
    }
}

/** A correction keeps the original's clock and speaker lines, so it reads through the same path as the original. */
internal fun recordReadingText(original: String, correction: String?, rendered: String?, audio: Boolean,
    localize: ((String) -> String)?): String = when {
    audio -> readableTranscript(correction ?: rendered ?: original)
    localize != null -> localize(correction ?: original)
    else -> correction ?: original
}

@Composable
internal fun DetailInfo(source: String, start: Long, end: Long?, private: Boolean, title: String) {
    val format = uiFormat()
    val name = format.sourceName(source).takeUnless { it == title }
    val time = format.searchTime(start, format.inAnotherYear(start), end)
    val duration = end?.takeIf { it > start }?.let {
        if (isConversation(source)) format.recordingDuration(it - start) else format.durationLabel(it - start)
    }
    if (source != Sources.AUDIO) {
        RecordByline(source, name, time, duration, private = private)
        return
    }
    // Keep the recording range together on the left. The whole source line
    // wraps underneath it before the clock or the privacy mark is squeezed.
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
        verticalArrangement = Arrangement.spacedBy(4.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        val clock = remember(time) { clockStart.find(time)?.range?.first?.takeIf { it > 0 } }
        ReadingText(time, Modifier.padding(end = 8.dp), style = clockStyle, color = tacitColors.muted, breakAt = clock)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), itemVerticalAlignment = Alignment.CenterVertically) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                if (private) PrivacyLock()
                Icon(PhIcons.Phone, if (name == null) format.sourceName(source) else null,
                    Modifier.size(16.dp), tint = tacitColors.muted)
                name?.let { Caption(it) }
            }
            duration?.let { Caption(if (name == null) it else "· $it") }
        }
    }
}

private val clockStart = Regex("""[0-9]{1,2}:[0-9]{2}""")

/** Local and synced records keep the source, date range and duration together as units when wrapping. */
@Composable
internal fun RecordByline(
    source: String, name: String?, time: String, duration: String?,
    modifier: Modifier = Modifier, private: Boolean = false, context: String? = null,
) {
    FlowRow(
        modifier, horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            SourceIcon(source, 18.dp, if (name == null) Modifier else Modifier.clearAndSetSemantics {})
            name?.let { Caption(it) }
            if (private) PrivacyLock()
        }
        // Prefer the boundary between the date and the whole range over an orphaned AM or PM.
        val clock = remember(time) { clockStart.find(time)?.range?.first?.takeIf { it > 0 } }
        ReadingText(time, style = clockStyle, color = tacitColors.muted, breakAt = clock)
        duration?.let { Caption(it) }
        context?.let { Caption(it) }
    }
}

@Composable
internal fun ReadingBody(body: String) {
    SelectionContainer { ReadingText(body) }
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
internal fun TranscriptSpeaker(speaker: String, named: Boolean = false) {
    if (speaker.isBlank()) return
    val strings = uiStrings()
    val lang = uiFormat().lang
    DisableSelection {
        Text(if (named) speaker else speakerDisplayName(speaker, lang, strings), style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.SemiBold, color = if (!named && speaker == SPEAKER_ME) tacitColors.accent else tacitColors.ink)
    }
}

@Composable
internal fun DetailLink(label: String, expanded: Boolean? = null, count: Int = 1, action: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .clickable(enabled = LocalContentActive.current, role = Role.Button, onClick = action)
            .then(if (expanded != null) Modifier.disclosureState(expanded) else Modifier),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Every one of these opens, switches or expands something, so it reads as a link rather than a note.
        Text(label, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.Medium, color = tacitColors.accent)
        if (expanded != null) ExpandChevron(expanded, tacitColors.accent, count = count)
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
