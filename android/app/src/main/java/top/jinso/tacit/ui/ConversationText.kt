package top.jinso.tacit.ui

import top.jinso.tacit.R
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.core.speakerDisplayName
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.components.*


private data class ConversationPart(
    val record: HistoryRecord,
    val transcript: TranscriptDetail,
    val sensitive: Boolean,
    val corrected: Boolean,
)

private data class ConversationContents(
    val parts: List<ConversationPart>,
    val excluded: Set<String>,
    val summary: ConversationSummary?,
    val vaultVersion: Long,
    val audioVersion: Long,
)

@Composable
internal fun ConversationDetail(
    records: List<HistoryRecord>, app: TacitApp, vault: Vault, onBack: () -> Unit, notify: (String) -> Unit,
    target: ConversationSearchTarget?,
    onSelect: (HistoryRecord) -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val ordered = remember(records) { records.sortedBy { it.start } }
    val audio = remember(app) { AudioController(app) }
    val audioChanges by audio.changes.collectAsState()
    val changes by vault.changes.collectAsState()
    var refresh by remember { mutableIntStateOf(0) }
    val loaded by produceState<Result<ConversationContents>?>(
        null, ordered, changes, audioChanges, refresh,
    ) {
        // Stops between records when a newer change restarts the load, so reloads never pile up behind each other.
        value = try {
            Result.success(withContext(Dispatchers.IO) {
                val current = ordered.mapNotNull { previous ->
                    ensureActive()
                    val record = vault.get(previous.id) ?: return@mapNotNull null
                    record to vault.corrections(record.id).maxWithOrNull(correctionOrder)
                }
                ensureActive()
                val originals = current.filter { (record, latest) -> record.source == Sources.AUDIO && latest == null }
                    .associate { (record, _) -> record.id to record.body }
                val rendered = if (originals.isEmpty()) emptyMap()
                    else runCatching { audio.transcriptDetails(originals).get() }.getOrDefault(emptyMap())
                val parts = current.map { (record, latest) ->
                    val original = latest?.body ?: record.body
                    ConversationPart(record, rendered[record.id] ?: TranscriptDetail(original),
                        record.sensitivity == "private" || latest?.sensitivity == "private", corrected = latest != null)
                }
                val ids = parts.map { it.record.id }.toSet()
                val excluded = if (ids.isEmpty()) emptySet() else vault.summaryExclusions(ids)
                val summary = if (ids.isEmpty() || parts.any { it.sensitive } || excluded.isNotEmpty()) null
                    else vault.summaries().firstOrNull { m -> m.recordIds.any(ids::contains) }
                ConversationContents(parts, excluded, summary, changes, audioChanges)
            })
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            Result.failure(error)
        }
    }
    val contents = loaded?.getOrNull()
    val parts = contents?.parts.orEmpty()
    var expanded by rememberSaveable(ordered.first().id) { mutableStateOf(false) }
    var located by rememberSaveable(target) { mutableStateOf(false) }
    var excluding by remember { mutableStateOf<Set<String>>(emptySet()) }
    val scope = rememberCoroutineScope()
    if (excluding.isNotEmpty()) AlertDialog(
        onDismissRequest = { excluding = emptySet() },
        title = { Text(strings.text(R.string.exclude_from_summaries_title)) },
        text = { Text(strings.text(R.string.exclude_from_summaries_message)) },
        confirmButton = {
            TextAction(strings.text(R.string.exclude_from_summaries), {
                val ids = excluding
                excluding = emptySet()
                scope.launch {
                    try {
                        withContext(Dispatchers.IO + NonCancellable) {
                            vault.excludeFromSummaries(ids)
                            app.sync.withdrawTimelineRecords(ids)
                        }
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        notify(strings.text(R.string.exclude_from_summaries_failed))
                    }
                }
            })
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), { excluding = emptySet() }) },
    )
    val context = LocalContext.current
    // Reading keeps showing the last loaded text while a reload runs; copying and sharing wait for the current revision.
    val currentContent = contents?.takeIf { it.vaultVersion == changes && it.audioVersion == audioChanges }
    val summary = contents?.summary
    val title = summary?.title?.takeIf(String::isNotBlank)
    val hasPrivate = parts.any { it.sensitive }
    val dateTime = parts.takeIf { it.isNotEmpty() }?.let { current ->
        format.detailTimeLabel(current.first().record.start, current.maxOf { it.record.end ?: it.record.start }, includeYear = true)
    }
    val details = remember(parts) { parts.map { it.transcript } }
    val player = rememberTranscriptPlayer(audio, details, notify)
    // Check the live revisions before handing the text to another app or the clipboard.
    fun exportText(): String? {
        if (currentContent == null || dateTime == null || vault.changes.value != currentContent.vaultVersion ||
            audio.changes.value != currentContent.audioVersion) return null
        val turns = currentContent.parts.flatMap { part ->
            if (part.corrected) transcriptParagraphs(part.transcript.body)
            else readableTranscriptTurns(part.transcript.body).map { it.line }
        }
        return conversationShareText(title, dateTime, summary?.summary, summary?.points.orEmpty(), turns) {
            speakerDisplayName(it, format.lang, strings)
        }
    }
    val canExport = LocalContentActive.current && currentContent != null && dateTime != null &&
        details.any { it.body.isNotBlank() }
    Column(Modifier.fillMaxSize()) {
        PageBar("", onBack) {
            IconButton(enabled = canExport, onClick = {
                val text = exportText() ?: return@IconButton
                copyRecordText(context, text, hasPrivate)
                notify(strings.text(R.string.copied))
            }) { Icon(Icons.Outlined.ContentCopy, strings.text(R.string.copy)) }
            IconButton(enabled = canExport, onClick = {
                exportText()?.let { if (!shareRecordText(context, it)) notify(strings.text(R.string.operation_failed)) }
            }) { Icon(Icons.Outlined.Share, strings.text(R.string.share)) }
        }
        // Loading → the conversation as a cross-fade; the loading line itself only shows after a noticeable wait.
        LoadCrossfade(loaded == null) { loading ->
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 12.dp)) {
                if (loading) {
                    ProgressLine()
                    return@Column
                }
                if (contents == null) {
                    ReadRetryRow(strings.text(R.string.conversation_unavailable), { refresh++ })
                    return@Column
                }
                val current = contents.parts
                if (current.isEmpty()) {
                    Caption(strings.text(R.string.conversation_removed))
                    return@Column
                }
                val start = current.first().record.start
                val end = current.maxOf { (record, _) -> record.end ?: record.start }
                val private = current.any { it.sensitive }
                DetailInfo(Sources.AUDIO, start, end, private, includeYear = true)
                val ids = remember(current) { current.map { it.record.id }.toSet() }
                val excluded = contents.excluded
                // Like the Mac: what the conversation was about first, then the cleaned-up transcript.
                DetailTitle(title ?: format.conversationTitle(private))
                if (summary != null) {
                    ReadingBody(summary.summary)
                    summary.points.forEach { Text("· $it", Modifier.padding(top = 8.dp), color = tacitColors.readingBody, style = readingTextStyle) }
                    Spacer(Modifier.height(20.dp))
                }
                val reading = current.filter { it.transcript.body.isNotBlank() }
                if (reading.isEmpty()) Text(strings.text(R.string.conversation_no_transcript), color = tacitColors.muted)
                else Column(verticalArrangement = Arrangement.spacedBy(24.dp)) {
                    reading.forEach { part ->
                        key(part.record.id) {
                            // Located in the text on screen, so a reload in the background does not drop the highlight.
                            val match = remember(part, target, located) {
                                if (located || target?.recordId != part.record.id) null
                                else {
                                    val turns = if (part.corrected) transcriptParagraphs(part.transcript.body)
                                        else readableTranscriptTurns(part.transcript.body).map { it.line }
                                    transcriptMatches(turns, target.query).firstOrNull()
                                }
                            }
                            if (part.corrected) ReadingBody(part.transcript.body, transcript = true, match = match) { located = true }
                            else TranscriptReading(part.transcript, player, match = match) { located = true }
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
                DetailLink(strings.quantity(R.plurals.original_transcript_count, current.size, countLabel(current.size)), expanded) { expanded = !expanded }
                Reveal(expanded) {
                    current.forEach { (record, _) ->
                        EvidenceRow(format.clock(record.start, seconds = true), firstSentence(record.body).ifBlank { recordTitle(record.title, record.source, strings) },
                            record.sensitivity == "private", onClick = { onSelect(record) })
                    }
                }
                if (!private) Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), Arrangement.End, Alignment.CenterVertically) {
                    if (excluded.containsAll(ids)) Caption(strings.text(R.string.excluded_from_summaries))
                    else TextAction(strings.text(R.string.exclude_from_summaries), { excluding = ids })
                }
            }
        }
    }
}
