package top.jinso.tacit.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.localizeTranscriptLines
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Vault
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.components.*

private data class ConversationContent(
    val transcripts: List<ConversationTranscript>,
    val excluded: Set<String>,
    val summary: ConversationSummary?,
    val sourceTranscripts: Map<String, ConversationTranscript>,
    val sources: List<List<ConversationPointSource>>,
)

private data class RenderedConversationPart(val transcript: ConversationTranscript, val detail: TranscriptDetail) {
    val reading = readableConversationPart(transcript, detail.body)
    val lines = detail.body.lines().map(::transcriptLine)
}

private data class ConversationTurnRow(val part: RenderedConversationPart, val turnIndex: Int?) {
    val key get() = turnKey(part.transcript.record.id, turnIndex)
}

private data class OriginalLineRow(val transcript: ConversationTranscript, val lineIndex: Int) {
    val key get() = originalLineKey(transcript.revision.id, lineIndex)
    val text get() = transcript.lines[lineIndex]
}

private class ConversationJump(
    val summaryId: String,
    val pointIndex: Int,
    val sources: List<ConversationPointSource>,
)

private data class ConversationHighlight(
    val content: ConversationContent,
    val reading: List<RenderedConversationPart>,
    val ranges: Map<String, List<IntRange?>>,
    val opacity: State<Float>,
)

private fun turnKey(recordId: String, turnIndex: Int?) = "turn:$recordId:$turnIndex"
private fun originalLineKey(revisionId: String, lineIndex: Int) = "line:$revisionId:$lineIndex"
private const val SOURCE_HIGHLIGHT_HOLD_MS = 1_500L

@Composable
internal fun ConversationDetail(
    records: List<HistoryRecord>, app: TacitApp, vault: Vault, onBack: () -> Unit, notify: (String) -> Unit,
    onSelect: (HistoryRecord) -> Unit,
) {
    val strings = uiStrings()
    val ordered = remember(records) { records.sortedBy { it.start } }
    val audio = remember(app) { AudioController(app) }
    val audioChanges by audio.changes.collectAsState()
    val changes by vault.changes.collectAsState()
    val content by produceState<ConversationContent?>(null, ordered, changes) {
        value = withContext(Dispatchers.IO) {
            val transcripts = ordered.mapNotNull { previous ->
                ensureActive()
                val record = vault.get(previous.id) ?: return@mapNotNull null
                ConversationTranscript(record, vault.latestCorrection(record.id) ?: record)
            }
            val byId = transcripts.associateBy { it.record.id }
            val excluded = vault.summaryExclusions(byId.keys)
            val summary = if (transcripts.any { it.sensitive } || excluded.isNotEmpty()) null
                else vault.summaries().firstOrNull { it.recordIds.any(byId::containsKey) }
            // Summary groups can span more recording sessions than the timeline row that opened this page.
            val otherIds = summary?.pointSources.orEmpty().flatten().map { it.recordId }.toSet() - byId.keys
            val otherExclusions = vault.summaryExclusions(otherIds)
            val others = (otherIds - otherExclusions).mapNotNull { id ->
                ensureActive()
                val record = vault.get(id)?.takeIf { it.source == Sources.AUDIO } ?: return@mapNotNull null
                ConversationTranscript(record, vault.latestCorrection(id) ?: record).takeUnless { it.sensitive }
            }
            val sourceTranscripts = byId + others.associateBy { it.record.id }
            ConversationContent(transcripts, excluded, summary, sourceTranscripts,
                availablePointSources(summary?.pointSources, sourceTranscripts))
        }
    }
    // The summary and its current source IDs can be shown before the audio ledger finishes rendering.
    val transcripts = content?.transcripts
    val rendered by produceState<Pair<List<ConversationTranscript>, List<RenderedConversationPart>>?>(null, transcripts, audioChanges) {
        if (transcripts == null) return@produceState
        value = withContext(Dispatchers.IO) {
            val originals = transcripts.filter { it.record.source == Sources.AUDIO && !it.corrected }
                .associate { it.record.id to it.revision.body }
            val details = if (originals.isEmpty()) emptyMap()
                else runCatching { audio.transcriptDetails(originals).get() }.getOrDefault(emptyMap())
            transcripts to transcripts.map { transcript ->
                ensureActive()
                RenderedConversationPart(transcript, details[transcript.record.id] ?: TranscriptDetail(transcript.revision.body))
            }
        }
    }
    val reading = rendered?.takeIf { it.first == transcripts }?.second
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
    val wholeText = remember(transcripts) { transcripts.orEmpty().joinToString("\n\n") { it.revision.body } }
    val details = remember(reading) { reading.orEmpty().map { it.detail } }
    val player = rememberTranscriptPlayer(audio, details, notify)
    Column(Modifier.fillMaxSize()) {
        PageBar("", onBack) {
            IconButton(enabled = wholeText.isNotBlank(), onClick = {
                copyRecordText(context, wholeText, transcripts.orEmpty().any { it.sensitive })
                notify(strings.text(R.string.copied))
            }) { Icon(Icons.Outlined.ContentCopy, strings.text(R.string.copy)) }
        }
        LoadCrossfade(content == null) { loading ->
            val current = content.takeUnless { loading }
            if (current == null) Box(Modifier.padding(horizontal = 24.dp, vertical = 12.dp)) { ProgressLine() }
            else ConversationReading(current, reading, player, onSelect) { excluding = it }
        }
    }
}

@Composable
private fun ConversationReading(
    content: ConversationContent,
    reading: List<RenderedConversationPart>?,
    player: TranscriptPlayer,
    onSelect: (HistoryRecord) -> Unit,
    onExclude: (Set<String>) -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val transcripts = content.transcripts
    if (transcripts.isEmpty()) {
        Box(Modifier.padding(horizontal = 24.dp, vertical = 12.dp)) { Caption(strings.text(R.string.conversation_removed)) }
        return
    }
    val conversationId = transcripts.first().record.id
    val active = LocalContentActive.current
    val reduceMotion by rememberUpdatedState(LocalReduceMotion.current)
    val listState = rememberLazyListState()
    var expanded by rememberSaveable(conversationId) { mutableStateOf(false) }
    var rawRevisions by remember(conversationId) { mutableStateOf(emptySet<String>()) }
    var jump by remember(conversationId) { mutableStateOf<ConversationJump?>(null) }
    var highlight by remember(conversationId) { mutableStateOf<ConversationHighlight?>(null) }

    val turns = remember(reading) {
        reading.orEmpty().flatMap { part ->
            if (part.transcript.corrected && part.detail.body.isNotBlank()) listOf(ConversationTurnRow(part, null))
            else part.reading.turns.indices.map { ConversationTurnRow(part, it) }
        }
    }
    val rawTranscripts = remember(content.sourceTranscripts, expanded, rawRevisions) {
        if (!expanded) emptyList() else content.sourceTranscripts.values
            .filter { it.revision.id in rawRevisions }.sortedBy { it.record.start }
    }
    val originalLines = remember(rawTranscripts) {
        rawTranscripts.flatMap { transcript ->
            transcript.lines.mapIndexed { index, _ -> OriginalLineRow(transcript, index) }
        }
    }
    val originalCount = remember(transcripts, rawTranscripts) { (transcripts + rawTranscripts).distinct().size }
    val latestContent by rememberUpdatedState(content)
    val latestReading by rememberUpdatedState(reading)
    val latestTurns by rememberUpdatedState(turns)
    val latestOriginalLines by rememberUpdatedState(originalLines)
    LaunchedEffect(jump, active) {
        val request = jump ?: return@LaunchedEffect
        try {
            highlight = null
            if (!active) return@LaunchedEffect
            // One replaceable request. Resolve against the version that is ready to display.
            val (current, loaded) = snapshotFlow { latestReading?.let { latestContent to it } }.filterNotNull().first()
            if (current.summary?.id != request.summaryId) return@LaunchedEffect
            val valid = current.sources.getOrNull(request.pointIndex).orEmpty()
            val targets = request.sources.filter { it in valid }
            if (targets.isEmpty()) return@LaunchedEffect
            val parts = loaded.associateBy { it.transcript.record.id }
            val originalRevisions = mutableSetOf<String>()
            val positions = targets.map { source ->
                val passage = parts[source.recordId]?.reading?.passages?.get(source.lineIndex)
                if (passage != null) turnKey(source.recordId, passage.turnIndex) to passage.range
                else {
                    originalRevisions += source.revisionId
                    // A raw citation covers the entire displayed line, including its localized speaker label.
                    originalLineKey(source.revisionId, source.lineIndex) to null
                }
            }
            if (originalRevisions.isNotEmpty()) {
                rawRevisions = originalRevisions
                expanded = true
            }
            val firstKey = positions.first().first
            val index = snapshotFlow {
                if (latestContent != current || latestReading !== loaded || (originalRevisions.isNotEmpty() && !expanded)) -1
                else {
                    // One header precedes the turns, and the original-transcript link precedes its lines.
                    val turn = latestTurns.indexOfFirst { it.key == firstKey }
                    val line = latestOriginalLines.indexOfFirst { it.key == firstKey }
                    val row = when {
                        turn >= 0 -> 1 + turn
                        line >= 0 -> 2 + latestTurns.size + line
                        else -> null
                    }
                    row?.takeIf { it < listState.layoutInfo.totalItemsCount }
                }
            }.filterNotNull().first()
            if (index < 0) return@LaunchedEffect
            if (reduceMotion) listState.scrollToItem(index) else listState.animateScrollToItem(index)
            val opacity = Animatable(1f)
            highlight = ConversationHighlight(current, loaded, positions.groupBy({ it.first }, { it.second }), opacity.asState())
            delay(SOURCE_HIGHLIGHT_HOLD_MS)
            if (!reduceMotion) opacity.animateTo(0f, Motion.exit())
        } finally {
            if (jump === request) {
                highlight = null
                jump = null
            }
        }
    }

    val private = transcripts.any { it.sensitive }
    val summary = content.summary
    SelectionContainer {
        LazyColumn(
            Modifier.fillMaxSize(), state = listState,
            contentPadding = PaddingValues(horizontal = 24.dp, vertical = 12.dp),
        ) {
            item("summary") {
                DisableSelection {
                    val start = transcripts.first().record.start
                    val end = transcripts.maxOf { it.record.end ?: it.record.start }
                    DetailInfo(Sources.AUDIO, start, end, private)
                    DetailTitle(summary?.title ?: format.conversationTitle(private))
                }
                if (summary != null) {
                    ReadingBody(summary.summary)
                    summary.points.forEachIndexed { index, point ->
                        val sources = content.sources.getOrNull(index).orEmpty()
                        if (conversationPointIsSelectable(sources)) {
                            SummaryPointText(point)
                        } else DisableSelection {
                            SummaryPointText(point, Modifier.fillMaxWidth().clickable(
                                enabled = active,
                                onClickLabel = strings.text(R.string.conversation_jump_to_source),
                                role = Role.Button,
                            ) { jump = ConversationJump(summary.id, index, sources) })
                        }
                    }
                    Spacer(Modifier.height(20.dp))
                }
                if (reading == null) ProgressLine()
                else if (reading.none { it.detail.body.isNotBlank() }) {
                    Text(strings.text(R.string.conversation_no_transcript), color = tacitColors.muted)
                }
            }
            itemsIndexed(turns, key = { _, row -> row.key }) { index, row ->
                val part = row.part
                val audio = part.detail.audio.filterValues(player::available)
                val gap = when {
                    index == 0 -> 0.dp
                    turns[index - 1].part === part && audio.isEmpty() -> 20.dp
                    else -> 24.dp
                }
                Box(Modifier.padding(top = gap)) {
                    if (row.turnIndex == null) ReadingBody(part.detail.body, transcript = true)
                    else {
                        val turn = part.reading.turns[row.turnIndex]
                        val text = sourceHighlight(turn.line.text, row.key,
                            highlight?.takeIf { it.content == content && it.reading === reading })
                        TranscriptTurnReading(turn, part.lines, audio, player, text)
                    }
                }
            }
            item("originals") {
                DisableSelection {
                    Spacer(Modifier.height(12.dp))
                    DetailLink(strings.quantity(R.plurals.original_transcript_count, originalCount, countLabel(originalCount)), expanded) {
                        expanded = !expanded
                        if (!expanded) rawRevisions = emptySet()
                    }
                }
            }
            itemsIndexed(originalLines, key = { _, row -> row.key }) { index, row ->
                val startsRecord = index > 0 && originalLines[index - 1].transcript != row.transcript
                if (row.text.isBlank()) Spacer(Modifier.height(12.dp))
                else {
                    val source = highlight?.takeIf { it.content == content && it.reading === reading && row.key in it.ranges }
                    val text = originalSourceText(row.text, format.lang, strings, source?.let { sourceHighlightStyle(it) })
                    Text(text, Modifier.padding(top = if (startsRecord) 24.dp else 0.dp),
                        color = tacitColors.readingBody, style = readingTextStyle)
                }
            }
            if (expanded) itemsIndexed(transcripts, key = { _, transcript -> "record:${transcript.record.id}" }) { _, transcript ->
                val record = transcript.record
                DisableSelection {
                    EvidenceRow(format.clock(record.start, seconds = true), firstSentence(record.body).ifBlank { recordTitle(record.title, record.source, strings) },
                        record.sensitivity == "private", onClick = { onSelect(record) })
                }
            }
            if (!private) item("exclude") {
                val ids = transcripts.map { it.record.id }.toSet()
                DisableSelection {
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), Arrangement.End, Alignment.CenterVertically) {
                        if (content.excluded.containsAll(ids)) Caption(strings.text(R.string.excluded_from_summaries))
                        else TextAction(strings.text(R.string.exclude_from_summaries), { onExclude(ids) })
                    }
                }
            }
        }
    }
}

@Composable
private fun sourceHighlight(text: String, key: String, highlight: ConversationHighlight?) = buildAnnotatedString {
    append(text)
    val ranges = highlight?.ranges?.get(key)
    if (ranges != null) {
        val style = sourceHighlightStyle(highlight)
        for (range in ranges.filterNotNull()) addStyle(style, range.first, range.last + 1)
    }
}

@Composable
private fun sourceHighlightStyle(highlight: ConversationHighlight) =
    SpanStyle(background = tacitColors.accentContainer.copy(alpha = highlight.opacity.value))

internal fun originalSourceText(raw: String, lang: AppLang, strings: UiStrings, style: SpanStyle?) = buildAnnotatedString {
    append(localizeTranscriptLines(raw, lang, strings))
    if (style != null) addStyle(style, 0, length)
}

internal fun conversationPointIsSelectable(sources: List<ConversationPointSource>): Boolean = sources.isEmpty()

@Composable
private fun SummaryPointText(point: String, modifier: Modifier = Modifier) {
    Text("· $point", modifier.padding(top = 8.dp), color = tacitColors.readingBody, style = readingTextStyle)
}
