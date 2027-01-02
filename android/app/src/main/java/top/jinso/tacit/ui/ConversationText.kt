package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.localizeTranscriptLines
import top.jinso.tacit.core.numberedParticipant
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.TranscriptTurn
import top.jinso.tacit.core.speakerDisplayName
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.RejectedConversationLine
import top.jinso.tacit.core.editableTranscriptLine
import top.jinso.tacit.core.trimLineText
import top.jinso.tacit.core.speakerChoices
import top.jinso.tacit.core.transcriptSpeakerLabels
import top.jinso.tacit.core.transcriptSpeaker
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.EditHints
import top.jinso.tacit.data.Vault
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.components.*

internal data class ConversationContent(
    val transcripts: List<ConversationTranscript>,
    val excluded: Set<String>,
    val summary: ConversationSummary?,
    val sourceTranscripts: Map<String, ConversationTranscript>,
    val sources: List<List<ConversationPointSource>>,
    val editable: Set<String>,
    val cutRoots: Set<String>,
    val originals: Map<String, Map<Int, String>>,
    val speakerOriginals: Map<String, Map<Int, String>>,
    val conflicts: Map<String, Map<Int, RejectedConversationLine>>,
    val vaultVersion: Long,
)

/**
 * What a conversation page shows: its own transcripts, the summary, and the other recordings the summary's points
 * cite, each with the names given in the conversation (including a changed line's original speaker, for "Restore").
 */
internal fun loadConversationContent(vault: Vault, ordered: List<HistoryRecord>, version: Long, active: () -> Unit = {}): ConversationContent {
    val transcripts = ordered.mapNotNull { previous ->
        active()
        val record = vault.get(previous.id) ?: return@mapNotNull null
        val revision = vault.latestCorrection(record.id) ?: record
        ConversationTranscript(record, revision, vault.participantAliases(record.id, revision.body,
            also = vault.changedSpeakerParticipants(record.id, revision)))
    }
    val byId = transcripts.associateBy { it.record.id }
    val excluded = vault.summaryExclusions(byId.keys)
    val summary = if (transcripts.any { it.sensitive } || excluded.isNotEmpty()) null
        else vault.summaries().firstOrNull { it.recordIds.any(byId::containsKey) }
    // Summary groups can span more recording sessions than the timeline row that opened this page.
    val otherIds = summary?.pointSources.orEmpty().flatten().map { it.recordId }.toSet() - byId.keys
    val otherExclusions = vault.summaryExclusions(otherIds)
    val others = (otherIds - otherExclusions).mapNotNull { id ->
        active()
        val record = vault.get(id)?.takeIf { it.source == Sources.AUDIO } ?: return@mapNotNull null
        val revision = vault.latestCorrection(id) ?: record
        ConversationTranscript(record, revision, vault.participantAliases(id, revision.body, allowPrivate = false,
            also = vault.changedSpeakerParticipants(id, revision)))
            .takeUnless { it.sensitive }
    }
    val sourceTranscripts = byId + others.associateBy { it.record.id }
    val editable = sourceTranscripts.keys.filterTo(mutableSetOf(), vault::canCorrectConversationLine)
    val previous = sourceTranscripts.mapValues { (id, transcript) -> vault.previousConversationEdits(id, transcript.revision) }
    return ConversationContent(transcripts, excluded, summary, sourceTranscripts,
        availablePointSources(summary?.pointSources, sourceTranscripts), editable, vault.registeredCutRoots(byId.keys),
        previous.mapValues { it.value.texts }, previous.mapValues { it.value.speakers },
        editable.associateWith(vault::conflictedConversationLines), version)
}

internal data class RenderedConversation(
    val transcripts: List<ConversationTranscript>,
    val details: Map<String, TranscriptDetail>,
    val paragraphs: List<ConversationParagraph>,
    val audioVersion: Long,
)

private data class OriginalLineRow(val transcript: ConversationTranscript, val lineIndex: Int) {
    val source get() = transcript.source(lineIndex)
    val text get() = transcript.lines[lineIndex]
}

private class ConversationJump(
    val summaryId: String?,
    val pointIndex: Int?,
    val sources: List<ConversationPointSource>,
) {
    fun resolve(content: ConversationContent): ConversationHighlight? {
        val targets = if (pointIndex != null) {
            if (content.summary?.id != summaryId) return null
            val valid = content.sources.getOrNull(pointIndex).orEmpty()
            sources.filter { it in valid }
        } else availablePointSources(listOf(sources), content.sourceTranscripts).single()
        return if (targets.isEmpty()) null else ConversationHighlight(content, targets)
    }
}

private class ConversationHighlight(
    val content: ConversationContent,
    val sources: List<ConversationPointSource>,
) {
    val roots = sources.map { it.recordId }.toSet()
    val opacity = Animatable(1f)
}

// Only materialize a distant turn. Moving an already visible match to the
// top can move just enough of a short conversation to clip its title.
internal suspend fun LazyListState.prepareTranscriptMatch(index: Int): Boolean {
    val layout = snapshotFlow { layoutInfo }.first { it.totalItemsCount > index && it.viewportSize.height > 0 }
    val row = layout.visibleItemsInfo.firstOrNull { it.index == index }
    if (row == null) {
        scrollToItem(index, -layout.viewportSize.height / 4)
        return false
    }
    return row.offset >= layout.viewportStartOffset && row.offset + row.size <= layout.viewportEndOffset
}

private fun turnKey(index: Int, paragraph: ConversationParagraph): String {
    val first = paragraph.sentences.first().source ?: return "turn:$index"
    return "turn:${first.revisionId}:${first.lineIndex}"
}
private const val SOURCE_HIGHLIGHT_HOLD_MS = 1_500L

@Composable
internal fun ConversationDetail(
    records: List<HistoryRecord>, app: TacitApp, vault: Vault, onBack: () -> Unit, notify: (String) -> Unit,
    target: ConversationSearchTarget?,
    edits: TranscriptEdits,
    mixed: Boolean = false, onCut: ((SegmentSelection) -> Unit)? = null,
    onOpenMedia: ((MediaTarget) -> Unit)? = null,
    onSelect: (HistoryRecord) -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val ordered = remember(records) { records.sortedWith(compareBy({ it.start }, { it.id })) }
    val find = remember(ordered) { ConversationFind() }
    val audio = remember(app) { AudioController(app) }
    val audioChanges by audio.changes.collectAsState()
    val changes by vault.changes.collectAsState()
    var refresh by remember { mutableIntStateOf(0) }
    // Keeps showing the last loaded version while a reload runs; a failed read offers a retry.
    val loaded by produceState<Result<ConversationContent>?>(null, ordered, changes, refresh) {
        val version = changes
        value = try { Result.success(withContext(Dispatchers.IO) {
            loadConversationContent(vault, ordered, version) { ensureActive() }
        }) } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            Result.failure(error)
        }
    }
    val content = loaded?.getOrNull()
    // The summary and its current source IDs can be shown before the audio ledger finishes rendering.
    val transcripts = content?.transcripts
    val rendered by produceState<RenderedConversation?>(null, audioChanges) {
        // Start preparing the reading as soon as the text is published. Waiting
        // for the next composition adds a frame to every cold detail open.
        val version = audioChanges
        snapshotFlow { loaded?.getOrNull()?.transcripts }.collectLatest { lines ->
            if (lines == null) return@collectLatest
            value = withContext(Dispatchers.IO) {
                val originals = lines.filter { it.record.source == Sources.AUDIO }
                    .associate { it.record.id to it.record.body }
                val details = if (originals.isEmpty()) emptyMap()
                    else runCatching { audio.transcriptDetails(originals).get() }.getOrDefault(emptyMap())
                RenderedConversation(lines, details, readableConversation(lines, details), version)
            }
        }
    }
    val reading = rendered?.takeIf { it.transcripts == transcripts }
    var excluding by remember { mutableStateOf<Set<String>>(emptySet()) }
    val scope = rememberCoroutineScope()
    if (excluding.isNotEmpty()) TacitDialog(
        onDismissRequest = { excluding = emptySet() },
        title = { Text(strings.text(R.string.exclude_from_summaries_title)) },
        text = { Text(strings.text(R.string.exclude_from_summaries_message)) },
        confirmButton = {
            TextAction(strings.text(R.string.exclude_confirm), {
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
    val details = remember(reading) { reading?.details?.values?.toList().orEmpty() }
    val originals = remember(transcripts) {
        transcripts.orEmpty().filter { !it.corrected && !it.sensitive && it.record.source == Sources.AUDIO }
            .map { it.record }
    }
    val player = rememberTranscriptPlayer(audio, details, notify, app, originals)
    // Copying and sharing wait for the current revision of both the records and the audio ledger.
    val currentContent = content?.takeIf { it.vaultVersion == changes }
    val currentReading = rendered?.takeIf { currentContent != null && it.transcripts == currentContent.transcripts && it.audioVersion == audioChanges }
    val summary = content?.summary
    val title = summary?.title?.takeIf(String::isNotBlank)
    val hasPrivate = transcripts.orEmpty().any { it.sensitive || it.aliases.values.any { alias -> alias.private } }
    val dateTime = transcripts?.takeIf { it.isNotEmpty() }?.let { current ->
        format.detailTimeLabel(current.first().record.start, current.maxOf { it.record.end ?: it.record.start }, includeYear = true)
    }
    // Check the live revisions before handing the text to another app or the clipboard.
    fun exportText(): String? {
        if (currentContent == null || currentReading == null || dateTime == null ||
            vault.changes.value != currentContent.vaultVersion || audio.changes.value != currentReading.audioVersion) return null
        return conversationShareText(title, dateTime, summary?.summary, summary?.points.orEmpty(), currentReading.paragraphs) {
            speakerDisplayName(it, format.lang, strings)
        }
    }
    val canExport = LocalContentActive.current && currentReading != null && dateTime != null &&
        currentReading.transcripts.any { it.revision.body.isNotBlank() }
    var preview by remember(transcripts, summary, format.lang) { mutableStateOf<ConversationPreview?>(null) }
    fun sharePreview(): ConversationPreview? {
        if (!canExport || currentContent == null ||
            vault.changes.value != currentContent.vaultVersion || audio.changes.value != currentReading.audioVersion) return null
        val spellings = summary?.nameSpellings.orEmpty().groupBy { it.source }
        val shown = currentReading.paragraphs.map { paragraph ->
            val (words, marks) = spellConversationParagraph(paragraph, spellings)
            paragraph.copy(line = paragraph.line.copy(text = paragraph.readingText(AnnotatedString(words), marks).text))
        }
        return conversationPreview(summary?.summary, shown) { speakerDisplayName(it, format.lang, strings) }
    }
    val active = LocalContentActive.current
    preview?.takeIf { currentContent != null && active }?.let { shown ->
        ConversationShareDialog(shown, hasPrivate, dismiss = { preview = null }, enabled = canExport, copy = { body ->
            // A live correction, removal or relisten also invalidates a selected copy.
            if (sharePreview() != shown) {
                preview = null
                notify(strings.text(R.string.operation_failed))
                false
            } else {
                copyRecordText(context, body, hasPrivate)
                true
            }
        }) { body ->
            preview = null
            // A correction, removal or relisten can arrive between opening the dialog and tapping Share.
            if (sharePreview() != shown || !shareRecordText(context, body)) notify(strings.text(R.string.operation_failed))
        }
    }
    Column(Modifier.fillMaxSize()) {
        // One bar at a time. In landscape the IME can leave room for just a field and a bar.
        if (!edits.active || transcripts.isNullOrEmpty()) {
            val roots = currentReading?.transcripts.orEmpty().mapNotNullTo(linkedSetOf()) { item ->
                item.record.id.takeIf { id -> item.revision.id == id &&
                    currentReading?.details?.get(id)?.audio?.values?.any { line ->
                        player.available(line) && line.processingExpiresAt?.let { System.currentTimeMillis() < it } != false
                    } == true }
            }
            RefineRecordingBar(app, audio, roots, player.stop, notify, onBack) {
                var copied by remember { mutableStateOf(false) }
                LaunchedEffect(copied) { if (copied) { delay(Motion.COPY_REVERT_MS); copied = false } }
                IconButton(enabled = canExport, onClick = {
                    val text = exportText() ?: return@IconButton
                    copyRecordText(context, text, hasPrivate)
                    notify(strings.text(R.string.copied))
                    copied = true
                }) { CopyCheckIcon(copied, strings.text(R.string.copy_conversation)) }
                IconButton(enabled = canExport, onClick = {
                    player.stop()
                    find.change(if (find.query == null) target?.query.orEmpty().takeUnless { find.used }.orEmpty() else null)
                }) { Icon(PhIcons.Search, strings.text(R.string.find_conversation), Modifier.size(21.dp)) }
                IconButton(enabled = canExport, onClick = {
                    player.stop()
                    preview = sharePreview()
                    if (preview == null) notify(strings.text(R.string.conversation_unavailable))
                }) { Icon(PhIcons.Send, strings.text(R.string.share_conversation), Modifier.size(22.dp)) }
            }
        }
        // Loading → the conversation as a cross-fade; the loading line itself only shows after a noticeable wait.
        LoadCrossfade(loaded == null) { loading ->
            val current = content.takeUnless { loading }
            when {
                loading -> Box(Modifier.padding(horizontal = 20.dp, vertical = 12.dp)) { ProgressLine() }
                current == null -> Box(Modifier.padding(horizontal = 20.dp, vertical = 12.dp)) {
                    ReadRetryRow(strings.text(R.string.conversation_unavailable), {
                        app.recentOperations.record(DiagnosticButton.RETRY)
                        refresh++
                    })
                }
                else -> Column {
                    ConversationReading(current, reading, player, target, vault, audio, onSelect, notify, edits,
                        current.vaultVersion == changes, app.prefs.editHints, scope, mixed, onCut, onRefresh = { refresh++ },
                        onExclude = { excluding = it }, find = find,
                        relatedMedia = {
                            if (active && !mixed && !hasPrivate && current.vaultVersion == changes && !edits.active) {
                                RecordingRetentionAction(audio, current.transcripts.mapTo(linkedSetOf()) { it.record.id },
                                    audioChanges, changes, notify)
                            }
                            if (onOpenMedia != null && current.vaultVersion == changes && !edits.active) {
                                RelatedMediaLinks(app, current.transcripts.map { it.record.id }, hasPrivate, onOpenMedia, currentReading)
                            }
                        })
                }
            }
        }
    }
}

@Composable
internal fun ConversationReading(
    content: ConversationContent,
    reading: RenderedConversation?,
    player: TranscriptPlayer,
    target: ConversationSearchTarget?,
    vault: Vault,
    audioController: AudioController,
    onSelect: (HistoryRecord) -> Unit,
    notify: (String) -> Unit,
    edits: TranscriptEdits,
    currentVersion: Boolean,
    editHints: EditHints,
    saveScope: CoroutineScope,
    mixed: Boolean,
    onCut: ((SegmentSelection) -> Unit)?,
    onRefresh: () -> Unit,
    onExclude: (Set<String>) -> Unit,
    find: ConversationFind? = null,
    relatedMedia: @Composable () -> Unit = {},
) {
    val format = uiFormat()
    val strings = uiStrings()
    val context = LocalContext.current
    val transcripts = content.transcripts
    if (transcripts.isEmpty() || target?.pinnedVersion != null && (
            target.recordId in content.excluded || content.sourceTranscripts[target.recordId]?.let {
                !it.sensitive && it.revision.id == target.pinnedVersion
            } != true)) {
        Box(Modifier.padding(horizontal = 20.dp, vertical = 12.dp)) { Caption(strings.text(R.string.conversation_removed)) }
        return
    }
    val conversationId = transcripts.first().record.id
    val active = LocalContentActive.current
    val pageVisible = rememberMomentPageVisible()
    val reduceMotion by rememberUpdatedState(LocalReduceMotion.current)
    val listState = rememberLazyListState()
    var rawSelected by rememberSaveable(conversationId) { mutableStateOf(false) }
    var showsRecords by rememberSaveable(conversationId) { mutableStateOf(false) }
    var extraRoots by remember(conversationId) { mutableStateOf(emptySet<String>()) }
    var jump by remember(conversationId) { mutableStateOf<ConversationJump?>(null) }
    var heldHighlight by remember(conversationId) { mutableStateOf<ConversationHighlight?>(null) }
    // The summary can be tapped before the transcript is ready. Revalidate against the version we will show.
    val request = jump
    val ready = reading != null && currentVersion
    val opening = if (request != null && ready && active) remember(request, content) { request.resolve(content) } else null
    val highlight = opening ?: heldHighlight
    val lookup = find?.query?.trim().orEmpty()
    val finding = lookup.isNotEmpty() && currentVersion
    val turns = reading?.paragraphs.orEmpty()
    var findAnchor by remember(content) { mutableStateOf<ConversationPointSource?>(null) }
    var browsed by remember(content) { mutableStateOf(false) }
    if (find?.query != null) {
        LaunchedEffect(lookup) {
            findAnchor = null
            browsed = false
        }
        if (finding) {
            val dragged by listState.interactionSource.collectIsDraggedAsState()
            if (dragged && !browsed) SideEffect { browsed = true }
        }
    }
    // Bring the same sentence back into the reading layout. A manual scroll or
    // a sentence omitted there must keep its position in the original lines.
    val closing = find?.query == null && (findAnchor != null || browsed)
    val paragraph = if (closing && !rawSelected && !browsed && currentVersion && findAnchor != null) {
        turns.indexOfFirst { turn -> turn.sentences.any { it.source == findAnchor } }
    } else -1
    val showRaw = rawSelected || opening != null || finding || (closing && paragraph < 0)
    if (closing) SideEffect {
        if (paragraph >= 0) listState.requestScrollToItem(1 + paragraph, -listState.layoutInfo.viewportSize.height / 4)
        else rawSelected = true
        findAnchor = null
        browsed = false
    }
    val ink = Modifier.transcriptInk(showRaw)
    var draft by edits.line
    var savingLine by remember(conversationId) { mutableStateOf(false) }
    var lineError by remember(conversationId) { mutableStateOf(false) }
    var nameDraft by edits.name
    val private = transcripts.any { it.sensitive }
    val voiceEligible = currentVersion && !private && transcripts.none { row -> row.aliases.values.any { it.private } }
    LaunchedEffect(voiceEligible) {
        if (!voiceEligible && nameDraft?.teaching != null) nameDraft = nameDraft?.copy(teaching = null)
    }
    var speakerPick by remember(conversationId) { mutableStateOf<SpeakerPick?>(null) }
    var savingSpeaker by remember(conversationId) { mutableStateOf(false) }
    fun speakerTitle(speaker: String) = speakerDisplayName(speaker, format.lang, strings)
    fun saveSpeaker(speaker: String) {
        val pick = speakerPick ?: return
        if (savingSpeaker) return
        savingSpeaker = true
        saveScope.launch {
            try {
                withContext(Dispatchers.IO) { vault.correctConversationSpeaker(pick.root, pick.edit, speaker) }
                editHints.recordAction(EditHints.Kind.CONVERSATION, completed = true)
            } catch (_: TranscriptLineConflict) {
                notify(strings.text(R.string.conversation_speaker_changed))
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                notify(strings.text(R.string.operation_failed))
            } finally {
                savingSpeaker = false
                speakerPick = null
            }
        }
    }
    var savingName by remember(conversationId) { mutableStateOf(false) }
    var nameError by remember(conversationId) { mutableStateOf(false) }
    fun nameTarget(source: ConversationPointSource?): ConversationAliasDraft? {
        if (source == null || source.recordId !in content.editable || !currentVersion || draft != null || nameDraft != null) return null
        val transcript = content.sourceTranscripts[source.recordId] ?: return null
        val participant = transcript.lines.getOrNull(source.lineIndex)?.let(::numberedParticipant) ?: return null
        val alias = transcript.aliases[participant]
        return ConversationAliasDraft(source, alias?.revision, alias?.name.orEmpty())
    }
    fun saveName() {
        val editing = nameDraft ?: return
        if (savingName || !editing.canSave || editing.teaching != null && !voiceEligible) return
        savingName = true
        nameError = false
        saveScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val source = editing.source
                    val knownScene = audioController.listConversations().get().singleOrNull { source.recordId in it.recordIds }
                    val scene = knownScene?.recordIds.orEmpty().toSet()
                    if (editing.teaching == null) {
                        vault.setParticipantAlias(source.recordId, source.revisionId, source.lineIndex, editing.expected,
                            editing.input, scene)
                    } else {
                        audioController.familiarVoices.teach(source, editing.expected, editing.input, scene, editing.teaching).get()
                    }
                }
                editHints.recordAction(EditHints.Kind.CONVERSATION, completed = true)
                nameDraft = null
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                nameError = true
            } finally { savingName = false }
        }
    }
    val nameEditor: @Composable () -> Unit = {
        nameDraft?.let { editing ->
            Column(Modifier.fillMaxWidth()) {
                ParticipantNameEditor(editing, savingName, nameError,
                    change = { nameDraft = editing.withName(it) }, save = ::saveName)
                if (voiceEligible) {
                    VoiceEditorOptions(audioController, editing, savingName, notify) { updated -> nameDraft = updated }
                }
            }
        }
    }
    LaunchedEffect(content.vaultVersion, draft?.awaiting) {
        val pending = draft?.takeIf { it.awaiting != null } ?: return@LaunchedEffect
        val root = content.sourceTranscripts[pending.root] ?: return@LaunchedEffect
        val index = pending.version.lineIndex
        if (content.conflicts[pending.root]?.get(index)?.awaiting != null) return@LaunchedEffect
        val text = root.lines.getOrNull(index)?.let(::editableTranscriptLine)?.text ?: return@LaunchedEffect
        if (trimLineText(text).isEmpty()) return@LaunchedEffect
        draft = pending.copy(version = pending.version.copy(expectedRevisionId = root.revision.id, originalText = text), awaiting = null)
    }
    fun saveLine() {
        val edited = draft ?: return
        if (savingLine || edited.awaiting != null) return
        savingLine = true
        lineError = false
        saveScope.launch {
            try {
                withContext(Dispatchers.IO) { vault.correctConversationLine(edited.root, edited.version, edited.input) }
                editHints.recordAction(EditHints.Kind.CONVERSATION, completed = true)
                draft = null
            } catch (error: TranscriptLineConflict) {
                val revision = error.revisionId
                val text = error.currentText
                if (revision != null && text != null && trimLineText(text).isNotEmpty()) {
                    draft = edited.copy(version = edited.version.copy(expectedRevisionId = revision, originalText = text), conflict = true)
                } else {
                    draft = null
                    copyRecordText(context, edited.input, content.sourceTranscripts[edited.root]?.sensitive == true)
                    notify(strings.text(R.string.conversation_line_gone_copied))
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                lineError = true
            } finally {
                savingLine = false
            }
        }
    }

    speakerPick?.let { pick ->
        SpeakerPicker(pick, savingSpeaker, ::speakerTitle, ::saveSpeaker, onDismiss = { speakerPick = null })
    }

    val chapters = remember(reading, content.summary, showRaw) {
        if (showRaw || reading == null || content.summary != null) emptyList()
        else conversationChapters(turns, transcripts, reading.details)
    }
    val jumpScope = rememberCoroutineScope()
    val hasEditableLine = remember(content) {
        transcripts.any { transcript ->
            transcript.record.id in content.editable &&
                transcript.lines.any { trimLineText(editableTranscriptLine(it).text).isNotEmpty() }
        }
    }
    val spellings = remember(content.summary, currentVersion) {
        if (currentVersion) content.summary?.nameSpellings.orEmpty().groupBy { it.source } else emptyMap()
    }
    // Each version's speakers are scanned once, not once per line shown.
    val speakerLabels = remember(content) { content.sourceTranscripts.mapValues { transcriptSpeakerLabels(it.value.revision.body) } }
    val roots = opening?.roots ?: extraRoots
    val originalLines = remember(content, showRaw, roots) {
        if (!showRaw) emptyList() else (transcripts + roots.mapNotNull(content.sourceTranscripts::get))
            .distinctBy { it.record.id }.sortedWith(compareBy({ it.record.start }, { it.record.id }))
            .flatMap { transcript -> transcript.lines.indices.map { OriginalLineRow(transcript, it) } }
    }
    val selection = if (currentVersion && onCut != null && !edits.active && !savingSpeaker && speakerPick == null &&
        originalLines.isNotEmpty() && content.cutRoots.isNotEmpty()) {
        remember(originalLines, content.cutRoots) {
            SegmentLineSelection(originalLines.map { it.transcript.record.id in content.cutRoots })
        }
    } else null

    // The deep link's version guard above remains in force during local find.
    // Only search the displayed originals, never stale revisions or other talks.
    val initial = target.takeUnless { find?.used == true }
    var currentMatch by remember(lookup, originalLines) { mutableIntStateOf(-1) }
    if (find?.query != null && active && !edits.active) {
        BackHandler { find.change(null) }
        var found by remember(lookup, originalLines, format, currentVersion) { mutableStateOf<List<Int>?>(null) }
        LaunchedEffect(lookup, originalLines, format, currentVersion) {
            if (!finding) return@LaunchedEffect
            delay(80)
            found = withContext(Dispatchers.Default) {
                conversationMatches(originalLines.size, lookup) { index ->
                    ensureActive()
                    val row = originalLines[index]
                    originalLineText(row.transcript.displayLine(row.lineIndex),
                        if (row.transcript.alias(row.lineIndex)?.name == null) format.lang else AppLang.ZH, strings, format)
                }
            }
        }
        ConversationFindBar(find, found) { index ->
            findAnchor = originalLines[index].source
            browsed = false
            currentMatch = index
            val layout = listState.layoutInfo
            val row = layout.visibleItemsInfo.find { it.index == index + 1 }
            if (row == null || row.offset < 0 || row.offset + row.size > layout.viewportEndOffset) {
                listState.requestScrollToItem(index + 1, -layout.viewportSize.height / 4)
            }
        }
    }
    // Search still highlights the whole transcript. A hit hidden by cleanup opens the exact raw line.
    var located by rememberSaveable(target) { mutableStateOf(false) }
    var locateLine by remember(target) { mutableStateOf(false) }
    val searchMatches = remember(turns, initial) {
        initial?.let { transcriptHighlights(turns.map { it.line }, it.query) }.orEmpty()
    }
    val searchPosition = remember(turns, initial) {
        val target = initial
        if (target?.pinnedVersion != null) {
            turns.withIndex().firstNotNullOfOrNull { (index, paragraph) ->
                paragraph.sentences.firstOrNull { sentence ->
                    sentence.source?.let { it.recordId == target.recordId && it.revisionId == target.pinnedVersion &&
                        it.lineIndex == target.lineIndex } == true
                }?.let { index to it.range }
            }
        } else if (target == null || target.lineIndex != null) null else turns.withIndex().firstNotNullOfOrNull { (index, paragraph) ->
            val first = paragraph.sentences.firstNotNullOfOrNull { sentence ->
                if (sentence.source?.recordId != target.recordId) return@firstNotNullOfOrNull null
                transcriptHighlights(listOf(sentence.line), target.query)[0]?.firstOrNull()?.let {
                    (it.first + sentence.range.first)..(it.last + sentence.range.first)
                }
            }
            first?.let { index to it }
        }
    }
    LaunchedEffect(reading, initial, active, request) {
        val target = initial
        if (located || !active || reading == null || target == null || request != null) return@LaunchedEffect
        if (!showRaw && searchPosition != null) {
            located = listState.prepareTranscriptMatch(1 + searchPosition.first)
            // A tall or partly visible paragraph still needs word-level positioning.
            locateLine = !located
        } else {
            val transcript = content.sourceTranscripts[target.recordId] ?: return@LaunchedEffect
            val line = target.lineIndex?.takeIf { it in transcript.lines.indices } ?: transcript.lines.indexOfFirst {
                transcriptHighlights(listOf(transcriptLine(it)), target.query).isNotEmpty()
            }
            if (line >= 0) {
                jump = ConversationJump(null, null, listOf(transcript.source(line)))
                located = true
            }
        }
    }
    // Commit the requested position with the new rows and their mark, before LazyColumn measures them.
    // Item zero is the heading. Leave a quarter screen of context above the first citation when possible.
    if (request != null && (ready || !active)) SideEffect {
        if (jump !== request) return@SideEffect
        jump = null
        heldHighlight = opening
        if (opening != null) {
            val first = opening.sources.first()
            val index = originalLines.indexOfFirst { it.lineIndex == first.lineIndex && it.source == first }
            if (index < 0) return@SideEffect
            // A point tapped while loading takes precedence over the search that opened the page.
            if (target != null) located = true
            player.stop()
            rawSelected = true
            extraRoots = opening.roots
            listState.requestScrollToItem(index + 1, -listState.layoutInfo.viewportSize.height / 4)
        }
    }
    LaunchedEffect(highlight, active) {
        if (highlight == null) return@LaunchedEffect
        try {
            if (!active) return@LaunchedEffect
            delay(SOURCE_HIGHLIGHT_HOLD_MS)
            if (!reduceMotion) highlight.opacity.animateTo(0f, Motion.exit())
        } finally {
            if (heldHighlight === highlight) heldHighlight = null
        }
    }

    val summary = content.summary
    val canName = remember(turns, content, currentVersion) {
        currentVersion && turns.any { turn -> turn.sentences.any { sentence ->
            val source = sentence.source
            source != null && source.recordId in content.editable &&
                content.sourceTranscripts[source.recordId]?.lines?.getOrNull(source.lineIndex)?.let(::numberedParticipant) != null
        } }
    }
    // The scaffold consumes the IME inset. Keep the edit bar out of the scrolling transcript.
    BackHandler(active && edits.active) { if (!savingLine && !savingName) edits.cancel() }
    TranscriptEditorLayout(actions = {
        if (selection?.start != null) SegmentSelectionBar(selection, mixed)
        val editingName = nameDraft
        val editingLine = draft
        if (editingName != null || editingLine != null) {
            val busy = savingName || savingLine
            val valid = if (editingName != null) editingName.canSave
            else editingLine?.let { edit ->
                content.sourceTranscripts[edit.root]?.lines?.getOrNull(edit.version.lineIndex)
                    ?.let { edit.canSave(editableTranscriptLine(it)) }
            } == true
            TranscriptEditorActions(busy, valid,
                cancel = edits::cancel,
                save = { if (editingName != null) saveName() else saveLine() })
        }
    }) { viewportHeight ->
        LazyColumn(
            Modifier.fillMaxSize().cancelOnBlank(selection), state = listState,
            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 12.dp),
        ) {
            item("summary") {
                val title = summary?.title?.takeIf(String::isNotBlank) ?: format.conversationTitle(private)
                DetailHeading(title) {
                    val start = transcripts.first().record.start
                    val end = transcripts.maxOf { it.record.end ?: it.record.start }
                    DetailInfo(Sources.AUDIO, start, end, private, title)
                }
                if (!finding) relatedMedia()
                Spacer(Modifier.height(if (finding) 24.dp else 8.dp))
                if (!finding && summary != null) {
                    ConversationOverview(summary.summary, summary.points.size) {
                        summary.points.forEachIndexed { index, point ->
                            val sources = content.sources.getOrNull(index).orEmpty()
                            if (conversationPointIsSelectable(sources)) {
                                SummaryPointText(index + 1, point)
                            } else DisableSelection {
                                SummaryPointText(index + 1, point) { jump = ConversationJump(summary.id, index, sources) }
                            }
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                }
                if (reading == null) ProgressLine()
                else if (!finding && transcripts.any { it.revision.body.isNotBlank() }) {
                    DisableSelection {
                        if (chapters.isNotEmpty() && currentVersion && !edits.active) {
                            var choosing by remember(chapters) { mutableStateOf(false) }
                            Box {
                                DetailLink(strings.text(R.string.conversation_jump_time)) { choosing = true }
                                TacitMenu(choosing && active, onDismissRequest = { choosing = false }) {
                                    for ((index, at) in chapters) {
                                        DropdownMenuItem(text = {
                                            Text(format.clock(at) + "  " + turns[index].line.text, maxLines = 1,
                                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                                        }, onClick = {
                                            choosing = false
                                            if (vault.changes.value == content.vaultVersion) {
                                                player.stop()
                                                jumpScope.launch { listState.scrollToItem(1 + index) }
                                            } else onRefresh()
                                        })
                                    }
                                }
                            }
                        }
                        TranscriptHeading(showRaw) {
                            if (savingName) return@TranscriptHeading
                            nameDraft = null
                            jump = null
                            heldHighlight = null
                            extraRoots = emptySet()
                            rawSelected = !showRaw
                            if (rawSelected) player.stop()
                            else if (!savingLine) draft = null
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    if (!showRaw && turns.isEmpty()) Caption(strings.text(R.string.conversation_no_transcript))
                    if (draft == null && nameDraft == null && editHints.shouldShow(
                            EditHints.Kind.CONVERSATION, currentVersion && hasEditableLine && (showRaw || turns.isNotEmpty()),
                        )
                    ) DisableSelection {
                        val hint = when {
                            showRaw -> R.string.conversation_raw_edit_hint
                            canName -> R.string.conversation_edit_hint
                            else -> R.string.conversation_open_raw_hint
                        }
                        EditHintLabel(editHints, EditHints.Kind.CONVERSATION, pageVisible, Modifier.padding(bottom = 12.dp), hint)
                    }
                } else if (!finding) Caption(strings.text(R.string.conversation_no_transcript))
            }
            if (!showRaw) itemsIndexed(turns, key = ::turnKey) { index, paragraph ->
                val audio = paragraph.sentences.mapIndexedNotNull { i, line -> line.audio?.takeIf(player::available)?.let { i to it } }.toMap()
                val match = searchPosition?.second?.takeIf { searchPosition.first == index }
                val locate: (() -> Unit)? = if (locateLine && !located && match != null) ({ located = true }) else null
                val allMatches = searchMatches[index].orEmpty()
                val matches = if (match != null) listOf(match) + allMatches.filterNot { it == match } else allMatches
                val sources = paragraph.sentences.mapNotNull { sentence ->
                    sentence.source?.let { it to sentence.line.text }
                }
                val (text, marks) = remember(paragraph, spellings) { spellConversationParagraph(paragraph, spellings) }
                val linkStyle = TextLinkStyles(style = SpanStyle(textDecoration = TextDecoration.Underline))
                val annotated = buildAnnotatedString {
                    append(text)
                    for (mark in marks) addLink(LinkAnnotation.Clickable("original:${mark.start}", linkStyle) {
                        notify(strings.text(R.string.conversation_spelling_original, mark.original))
                    }, mark.start, mark.end)
                }
                // Keep search offsets on the complete phrase, even for a repeated start.
                val display = if (matches.isEmpty()) paragraph.readingText(annotated, marks) else annotated
                Box(ink.padding(top = if (index == 0) 0.dp else 20.dp)) {
                    val offer = sources.firstNotNullOfOrNull { nameTarget(it.first) }
                    val open = offer?.let { edit -> { nameError = false; nameDraft = edit } }
                    Column {
                        val paragraphPrivate = sources.any { content.sourceTranscripts[it.first.recordId]?.sensitive == true }
                        ParticipantNameMenu(open, paragraphPrivate, copyText = {
                            val current = currentVersion && vault.changes.value == content.vaultVersion
                            if (!current) onRefresh()
                            display.text.takeIf { current }
                        }) {
                            TranscriptTurnReading(TranscriptTurn(paragraph.line, paragraph.sentences.indices.toList()),
                                paragraph.sentences.map { it.line }, audio, player, text = display, matches = matches, onLocated = locate,
                                backup = if (!currentVersion) emptyMap() else paragraph.backupLines(player.backups, content.sourceTranscripts),
                                clock = { line ->
                                    val sentence = paragraph.sentences[line]
                                    sentence.spokenAt?.let { format.clock(it, seconds = true) } ?: sentence.clock?.let(format::transcriptClock)
                                },
                                namedSpeaker = paragraph.named,
                                speakerAction = if (sources.size < 2) null else {
                                    { ConversationOriginalAction(sources) { jump = ConversationJump(null, null, listOf(it)) } }
                                })
                        }
                        if (sources.any { it.first == nameDraft?.source }) nameEditor()
                    }
                }
            }
            itemsIndexed(originalLines, key = { _, row -> "raw:${row.transcript.record.id}:${row.lineIndex}" }) { index, row ->
                val startsRecord = index > 0 && originalLines[index - 1].transcript != row.transcript
                // Each line can wrap, so lines of one recording need air between them too.
                val above = if (index == 0) 0.dp else if (startsRecord) 20.dp else 8.dp
                val root = row.transcript.record.id
                val rowDraft = draft?.takeIf { it.root == root && it.version.lineIndex == row.lineIndex }
                val parts = editableTranscriptLine(row.text)
                if (row.text.isBlank()) Spacer(Modifier.height(12.dp))
                else if (nameDraft?.source == row.transcript.source(row.lineIndex)) nameEditor()
                else if (rowDraft != null) Box(Modifier.padding(top = above)) {
                    ConversationInlineEditor(rowDraft, parts, savingLine, lineError, viewportHeight,
                        onChange = { draft = rowDraft.copy(input = it) }, onSave = ::saveLine)
                }
                else {
                    val source = highlight?.takeIf { it.content == content && row.source in it.sources }
                    val text = originalSourceText(row.transcript.displayLine(row.lineIndex),
                        if (row.transcript.alias(row.lineIndex)?.name == null) format.lang else AppLang.ZH,
                        strings, source?.let { sourceHighlightStyle(it) }, format)
                    val phrase = if (finding) lookup else initial?.query
                    val matches = phrase?.let {
                        transcriptHighlights(listOf(TranscriptLine("", text.text)), it)[0]
                    }.orEmpty()
                    val rejected = content.conflicts[root]?.get(row.lineIndex)
                    val canEdit = root in content.editable && trimLineText(parts.text).isNotEmpty() && draft == null && !savingLine && nameDraft == null
                    val naming = nameTarget(row.transcript.source(row.lineIndex))
                    val names = row.transcript.aliases.mapNotNull { (participant, alias) -> alias.name?.let { participant to it } }.toMap()
                    val speakerBefore = content.speakerOriginals[root]?.get(row.lineIndex)
                    val speaker = transcriptSpeaker(row.text)
                    val choices = if (!canEdit || !currentVersion || speaker == null || savingSpeaker) null
                        else speakerChoices(speakerLabels[root] ?: emptySet(), row.text, names, speakerBefore)
                            .takeIf { it.first.isNotEmpty() || it.second != null }
                    val selected = selection?.start == index
                    ConversationOriginalLine(text, ink.padding(top = above)
                        .then(if (selected) Modifier.background(tacitColors.accentContainer) else Modifier), matches,
                        findSelected = (index == currentMatch).takeIf { finding },
                        onCutStart = selection?.startAction(index),
                        onCutEnd = if (mixed) null else selection?.endAction(index) { first, last ->
                            fun point(i: Int) = originalLines[i].let {
                                Point(it.transcript.record.id, it.transcript.revision.id, it.lineIndex)
                            }
                            onCut?.invoke(SegmentSelection(transcripts.mapTo(mutableSetOf()) { it.record.id }, point(first), point(last)))
                        },
                        private = row.transcript.sensitive || row.transcript.alias(row.lineIndex)?.private == true,
                        before = content.originals[root]?.get(row.lineIndex),
                        speakerBefore = speakerBefore?.let { label ->
                            names[label.drop(3)].takeIf { label.startsWith("对方 ") } ?: speakerDisplayName(label, format.lang, strings)
                        },
                        rejected = rejected != null,
                        onName = naming?.let { edit -> { nameError = false; nameDraft = edit } },
                        onSpeaker = choices?.let { (candidates, restore) ->
                            {
                                speakerPick = SpeakerPick(root, TranscriptLineCorrection(row.transcript.revision.id, row.lineIndex,
                                    parts.text, speaker!!.label), candidates, restore)
                            }
                        },
                        canCopy = {
                            val current = currentVersion && vault.changes.value == content.vaultVersion &&
                                vault.isCurrentConversationRevision(root, row.transcript.revision.id)
                            if (!current) onRefresh()
                            current
                        },
                        onEdit = if (!canEdit) null else {
                            {
                                lineError = false
                                draft = ConversationLineDraft(root, TranscriptLineCorrection(row.transcript.revision.id, row.lineIndex, parts.text),
                                    rejected?.input ?: parts.text, conflict = rejected != null, awaiting = rejected?.awaiting)
                            }
                        })
                }
            }
            // The recordings open one by one for their own actions. Their first lines are already above, so they stay folded.
            if (showRaw) item("records") {
                DisableSelection {
                    DetailLink(strings.quantity(R.plurals.conversation_recordings, transcripts.size, countLabel(transcripts.size)),
                        showsRecords, transcripts.size) { showsRecords = !showsRecords }
                }
            }
            if (showRaw && showsRecords) itemsIndexed(transcripts, key = { _, transcript -> "record:${transcript.record.id}" }) { _, transcript ->
                val record = transcript.record
                DisableSelection {
                    EvidenceRow(format.clock(record.start, seconds = true), firstSentence(record.body).ifBlank { recordTitle(record.title, record.source, strings) },
                        record.sensitivity == "private", onClick = { onSelect(record) })
                }
            }
            if (!private) item("exclude") {
                val ids = transcripts.map { it.record.id }.toSet()
                DisableSelection {
                    Row(Modifier.padding(top = 32.dp).fillMaxWidth().heightIn(min = 48.dp), Arrangement.End, Alignment.CenterVertically) {
                        if (content.excluded.containsAll(ids)) Caption(strings.text(R.string.excluded_from_summaries))
                        else TextButton({ onExclude(ids) }, modifier = Modifier.heightIn(min = 48.dp), contentPadding = PaddingValues(0.dp)) {
                            Caption(strings.text(R.string.exclude_from_summaries))
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun TranscriptEditorActions(busy: Boolean, valid: Boolean, cancel: () -> Unit, save: () -> Unit) {
    val strings = uiStrings()
    Column(Modifier.fillMaxWidth().background(tacitColors.raised)) {
        GroupDivider()
        FlowRow(Modifier.fillMaxWidth().padding(horizontal = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween) {
            TextAction(strings.text(R.string.cancel), cancel, enabled = !busy)
            TextAction(strings.text(R.string.save), save, enabled = !busy && valid, color = tacitColors.accent)
        }
    }
}

@Composable
internal fun TranscriptEditorLayout(actions: @Composable () -> Unit, content: @Composable (Dp) -> Unit) {
    // The landscape keyboard can leave less than one text field plus a button
    // row. Place controls beside the field then, without remounting the focused editor.
    Layout(modifier = Modifier.fillMaxSize(), content = {
        BoxWithConstraints {
            SelectionContainer(Modifier.fillMaxSize()) { content(maxHeight) }
        }
        Box { actions() }
    }) { (text, bar), bounds ->
        val width = bounds.maxWidth
        val height = bounds.maxHeight
        val beside = height < 128.dp.roundToPx() && width >= 440.dp.roundToPx()
        val controls = bar.measure(bounds.copy(minWidth = 0, minHeight = 0,
            maxWidth = if (beside) minOf(width / 2, 240.dp.roundToPx()) else width))
        val editor = text.measure(androidx.compose.ui.unit.Constraints.fixed(
            if (beside) width - controls.width else width,
            if (beside) height else height - controls.height,
        ))
        layout(width, height) {
            editor.placeRelative(0, 0)
            if (beside) controls.placeRelative(editor.width, (height - controls.height) / 2)
            else controls.placeRelative(0, editor.height)
        }
    }
}

@Composable
private fun ConversationOriginalAction(
    sources: List<Pair<ConversationPointSource, String>>,
    onSource: (ConversationPointSource) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    DisableSelection {
        Box {
            TextButton(onClick = { open = true }, enabled = LocalContentActive.current, contentPadding = PaddingValues(2.dp)) {
                Text(uiStrings().text(R.string.conversation_show_source), style = MaterialTheme.typography.bodySmall,
                    color = tacitColors.muted)
            }
            TacitMenu(expanded = open, onDismissRequest = { open = false }) {
                for ((source, text) in sources) {
                    DropdownMenuItem(text = { Text(text) }, onClick = {
                        open = false
                        onSource(source)
                    })
                }
            }
        }
    }
}

@Composable
private fun sourceHighlightStyle(highlight: ConversationHighlight) =
    SpanStyle(background = tacitColors.accentContainer.copy(alpha = highlight.opacity.value))

// Search the exact localized line without allocating an AnnotatedString
// and span builder for every offscreen sentence on every keystroke.
private fun originalLineText(raw: String, lang: AppLang, strings: UiStrings, format: UiFormat) =
    format.transcriptTimes(localizeTranscriptLines(raw, lang, strings))

internal fun originalSourceText(raw: String, lang: AppLang, strings: UiStrings, style: SpanStyle?, format: UiFormat) = buildAnnotatedString {
    append(originalLineText(raw, lang, strings, format))
    if (style != null) addStyle(style, 0, length)
}

internal fun conversationPointIsSelectable(sources: List<ConversationPointSource>): Boolean = sources.isEmpty()

@Composable
private fun SummaryPointText(number: Int, point: String, onSource: (() -> Unit)? = null) {
    val link = if (onSource == null) Modifier else Modifier.clickable(
        enabled = LocalContentActive.current, role = Role.Button,
        onClickLabel = uiStrings().text(R.string.conversation_jump_to_source), onClick = onSource,
    )
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).then(link).padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        DisableSelection {
            Text(countLabel(number), Modifier.widthIn(min = 18.dp).alignByBaseline(), style = clockStyle,
                color = tacitColors.muted)
        }
        Text(point, Modifier.weight(1f).alignByBaseline(), color = tacitColors.readingBody, style = readingTextStyle)
        if (onSource != null) {
            Icon(PhIcons.Back, null, Modifier.size(18.dp).rotate(-135f), tint = tacitColors.accent)
        }
    }
}
