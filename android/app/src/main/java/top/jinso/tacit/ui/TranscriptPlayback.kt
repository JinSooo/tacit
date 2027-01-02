package top.jinso.tacit.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.RetainedUtterance
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.backup.CloudIssue
import top.jinso.tacit.backup.PhoneBackupService
import top.jinso.tacit.backup.PhoneLine
import top.jinso.tacit.backup.cloudIssue
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.TranscriptTurn
import top.jinso.tacit.core.transcriptClockPrefix
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.ui.components.Caption

internal fun ConversationParagraph.backupLines(
    choices: Map<String, Map<Int, PhoneLine>>, transcripts: Map<String, ConversationTranscript>,
): Map<Int, PhoneLine> = buildMap {
    for ((index, sentence) in sentences.withIndex()) {
        val source = sentence.source ?: continue
        val transcript = transcripts[source.recordId] ?: continue
        val target = choices[source.recordId]?.get(source.lineIndex) ?: continue
        if (target.audio.recordId != transcript.record.id || target.line != source.lineIndex ||
            source.recordId != source.revisionId || transcript.corrected || transcript.sensitive ||
            transcript.alias(source.lineIndex)?.private == true) continue
        val original = transcript.lines.getOrNull(source.lineIndex) ?: continue
        if (transcriptLine(original).text == sentence.line.text) put(index, target)
    }
}

internal class TranscriptPlayer(
    val playing: String?,
    val now: Long,
    val toggle: (TranscriptAudio) -> Unit,
    val stop: () -> Unit,
    val backups: Map<String, Map<Int, PhoneLine>> = emptyMap(),
    val fetching: String? = null,
    val problem: Pair<String, Int>? = null,
    val toggleBackup: (PhoneLine) -> Unit = {},
) {
    fun available(utterance: RetainedUtterance): Boolean = utterance.expiresAt?.let { now < it } != false
}

internal fun CloudIssue.lineProblem() = when (this) {
    CloudIssue.OFFLINE -> R.string.backup_line_offline
    CloudIssue.ACCESS, CloudIssue.ADDRESS -> R.string.backup_line_access
    CloudIssue.CHANGED, CloudIssue.AUDIO_CLEANUP -> R.string.backup_line_changed
    CloudIssue.MISSING -> R.string.backup_line_missing
    CloudIssue.INVALID -> R.string.backup_line_invalid
    CloudIssue.LIMITED -> R.string.cloud_limited
    else -> R.string.transcript_audio_unavailable
}

@Composable
internal fun rememberTranscriptPlayer(
    audio: AudioController,
    details: List<TranscriptDetail>,
    notify: (String) -> Unit,
    app: TacitApp,
    records: List<HistoryRecord>,
): TranscriptPlayer {
    val owner = remember { Any() }
    val lifecycle = (LocalActivity.current as? LifecycleOwner)?.lifecycle
    val active = LocalContentActive.current
    val playing by audio.playingSpeaker.collectAsState()
    val scope = rememberCoroutineScope()
    val unavailable = uiStrings().text(R.string.transcript_audio_unavailable)
    val service = remember(app) { PhoneBackupService(app) }
    val generation by app.vault.backupChanges.collectAsState()
    val archiveGeneration by app.vault.archiveChanges.collectAsState()
    val changes by app.vault.changes.collectAsState()
    val choices by produceState<Map<String, Map<Int, PhoneLine>>>(emptyMap(), records, generation, archiveGeneration, changes) {
        value = emptyMap()
        value = try { service.lineChoices(records) }
        catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { emptyMap() }
    }
    var action by remember { mutableIntStateOf(0) }
    var download by remember { mutableStateOf<Job?>(null) }
    var fetching by remember { mutableStateOf<String?>(null) }
    var problem by remember(records, generation, archiveGeneration) { mutableStateOf<Pair<String, Int>?>(null) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    fun cancelDownload() {
        download?.cancel()
        download = null
        fetching = null
        problem = null
    }
    val stop = {
        action++
        cancelDownload()
        audio.stopTranscriptPlayback(owner)
    }
    fun ready() = active && lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == true
    DisposableEffect(lifecycle, active, records) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> now = System.currentTimeMillis()
                Lifecycle.Event.ON_PAUSE -> stop()
                else -> Unit
            }
        }
        if (active) lifecycle?.addObserver(observer)
        onDispose {
            lifecycle?.removeObserver(observer)
            if (active) stop()
        }
    }
    val deadlines = remember(details) { details.flatMap { it.audio.values.mapNotNull(RetainedUtterance::expiresAt) }.distinct().sorted() }
    LaunchedEffect(deadlines, active) {
        now = System.currentTimeMillis()
        if (!active) return@LaunchedEffect
        for (deadline in deadlines) {
            if (deadline <= now) continue
            delay((deadline - System.currentTimeMillis()).coerceAtLeast(0))
            now = maxOf(deadline, System.currentTimeMillis())
        }
    }
    return TranscriptPlayer(playing, now, toggle = { target ->
        if (ready()) {
            cancelDownload()
            val ticket = ++action
            val playback = audio.playTranscript(target, owner)
            scope.launch {
                val failed = withContext(Dispatchers.IO) { runCatching { playback.get() }.isFailure }
                if (failed && action == ticket) notify(unavailable)
            }
        }
    }, stop = stop, backups = choices, fetching = fetching, problem = problem, toggleBackup = { target ->
        if (ready()) {
            val stopping = playing == target.key || fetching == target.key
            stop()
            if (!stopping) {
                val ticket = action
                fetching = target.key
                download = scope.launch {
                    try { service.playLine(target, owner) }
                    catch (cancel: CancellationException) { throw cancel }
                    catch (failure: Exception) {
                        if (action == ticket) {
                            val issue = failure.cloudIssue()
                            problem = target.key to when {
                                target.fromArchive && issue == CloudIssue.ACCESS -> R.string.archive_access
                                target.fromArchive && issue == CloudIssue.OFFLINE -> R.string.archive_line_offline
                                else -> issue.lineProblem()
                            }
                        }
                    } finally {
                        if (action == ticket) fetching = null
                    }
                }
            }
        }
    })
}

/** A synced clock is a wall time in the original transcript, not an offset from the record start. */
internal fun transcriptClockLabel(line: String): String? {
    val clock = transcriptClockPrefix.find(line.trimStart())?.value?.substring(1, 9) ?: return null
    return clock.takeIf { it.substring(0, 2) <= "23" && it[3] <= '5' && it[6] <= '5' }
}

private val leadingClock = Regex("""(?m)^[ \t]*(\[(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d(?:[ \u00A0\u202F](?:AM|PM))?])""")

/** Keep the literal timestamp in the selectable string, including the English clock's AM/PM suffix. */
@Composable
internal fun transcriptWithClocks(words: AnnotatedString): AnnotatedString {
    val color = tacitColors.muted
    return remember(words, color) {
        val style = SpanStyle(fontSize = clockStyle.fontSize, color = color, fontFeatureSettings = clockStyle.fontFeatureSettings)
        buildAnnotatedString {
            append(words)
            for (match in leadingClock.findAll(words.text)) {
                val span = match.groups[1]!!.range
                addStyle(style, span.first, span.last + 1)
            }
        }
    }
}

/** A conversation another device recorded: the reading version, without playback. */
@Composable
internal fun ReadOnlyConversation(paragraphs: List<ConversationParagraph>, truncated: Boolean = false) =
    ReadableParagraphs(paragraphs, emptyMap(), null, truncated)

@Composable
internal fun TranscriptReading(detail: TranscriptDetail, player: TranscriptPlayer?, record: HistoryRecord? = null) {
    val source = remember(record) { record?.let { ConversationTranscript(it, it) } }
    val paragraphs = remember(detail, source) {
        if (source == null) detail.paragraphs()
        else readableConversation(listOf(source), mapOf(source.record.id to detail))
    }
    ReadableParagraphs(paragraphs, if (player == null) emptyMap() else detail.audio.filterValues(player::available), player,
        backupSource = source)
}

@Composable
private fun ReadableParagraphs(
    paragraphs: List<ConversationParagraph>, audio: Map<Int, RetainedUtterance>, player: TranscriptPlayer?,
    truncated: Boolean = false, backupSource: ConversationTranscript? = null,
) {
    val format = uiFormat()
    SelectionContainer {
        Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
            paragraphs.forEachIndexed { index, paragraph ->
                key(index) {
                    val sentences = paragraph.sentences
                    val words = remember(paragraph) { paragraph.readingText(AnnotatedString(paragraph.line.text)) }
                    val suffix = if (truncated && index == paragraphs.lastIndex && !words.endsWith('…')) "…" else ""
                    TranscriptTurnReading(
                        TranscriptTurn(paragraph.line, sentences.indices.toList()), sentences.map { it.line },
                        sentences.mapIndexedNotNull { line, sentence ->
                            sentence.source?.lineIndex?.let(audio::get)?.let { line to it }
                        }.toMap(), player, text = words + AnnotatedString(suffix),
                        backup = if (backupSource == null || player == null) emptyMap()
                            else paragraph.backupLines(player.backups, mapOf(backupSource.record.id to backupSource)),
                        clock = { line -> sentences[line].let { sentence ->
                            sentence.spokenAt?.let { format.clock(it, seconds = true) } ?: sentence.clock?.let(format::transcriptClock)
                        } },
                    )
                }
            }
        }
    }
}

@Composable
internal fun TranscriptTurnReading(
    turn: TranscriptTurn,
    lines: List<TranscriptLine>,
    audio: Map<Int, RetainedUtterance>,
    player: TranscriptPlayer?,
    clock: (Int) -> String?,
    text: AnnotatedString = AnnotatedString(turn.line.text),
    matches: List<IntRange> = emptyList(),
    onLocated: (() -> Unit)? = null,
    speakerAction: (@Composable () -> Unit)? = null,
    namedSpeaker: Boolean = false,
    backup: Map<Int, PhoneLine> = emptyMap(),
) {
    val source = turn.sourceLines
    val remote = backup - audio.keys
    val cloud = source.singleOrNull()?.let(remote::get)
    val single = source.singleOrNull()?.let(audio::get)?.audio ?: cloud?.audio
    // Unlabelled lines may already include their literal clock. Keep their text and search offsets intact.
    val firstClock = if (turn.line.speaker.isEmpty() && transcriptClockPrefix.containsMatchIn(turn.line.text)) null
        else clock(source.first())
    if (single != null && player != null) {
        TranscriptAudioLine(text, firstClock, single, player, turn.line.speaker, namedSpeaker, matches, onLocated, cloud)
        return
    }
    var expanded by rememberSaveable { mutableStateOf(false) }
    val canExpand = source.size > 1 && player != null && source.any { it in audio || it in remote }
    val label = if (canExpand) uiStrings().text(if (expanded) R.string.transcript_hide_lines else R.string.transcript_show_lines) else null
    val toggle = if (label == null) Modifier else Modifier.heightIn(min = 48.dp).disclosureState(expanded).clickable(
        LocalContentActive.current, label, Role.Button,
    ) {
        if (expanded && player != null && source.any { line ->
            val key = audio[line]?.audio?.key ?: remote[line]?.key
            key != null && (key == player.playing || key == player.fetching)
        }) player.stop()
        expanded = !expanded
    }
    Column {
        Column(Modifier.fillMaxWidth().then(toggle), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            TranscriptByline(turn.line.speaker, firstClock, namedSpeaker) {
                if (label != null) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(label, color = tacitColors.accent, style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium)
                        ExpandChevron(expanded, tacitColors.accent, count = source.size)
                    }
                }
                speakerAction?.invoke()
            }
            TranscriptWords(text, matches = matches, onLocated = onLocated)
        }
        if (canExpand) Reveal(expanded, resize = true) {
            ActiveScope(expanded) {
                Column(Modifier.padding(start = 12.dp, top = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    for (index in source) {
                        val line = lines[index].text
                        val fromBackup = remote[index]
                        val target = audio[index]?.audio ?: fromBackup?.audio
                        if (target != null) TranscriptAudioLine(AnnotatedString(line), clock(index), target, player,
                            backup = fromBackup)
                        else Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            TranscriptByline("", clock(index))
                            TranscriptWords(line)
                        }
                    }
                }
            }
        }
    }
}

/** On narrow screens the speaker and clock share a line above the full-width text. */
@Composable
private fun TranscriptByline(
    speaker: String, clock: String?, named: Boolean = false, playing: Boolean? = null,
    actions: (@Composable () -> Unit)? = null,
) {
    DisableSelection {
        val identity: @Composable (Modifier) -> Unit = { modifier ->
            FlowRow(
                modifier.padding(end = 8.dp), itemVerticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                TranscriptSpeaker(speaker, named)
                if (clock != null) Text(clock, style = clockStyle,
                    color = if (playing == true) tacitColors.accent else tacitColors.muted, fontWeight = FontWeight.Normal)
            }
        }
        if (playing != null) {
            // Give the control a fixed trailing edge, even if a large speaker name wraps.
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                identity(Modifier.weight(1f))
                val label = uiStrings().text(if (playing) R.string.transcript_stop_audio else R.string.transcript_play_audio)
                RecordingPlaybackMark(playing, label)
            }
        } else FlowRow(
            Modifier.fillMaxWidth(), itemVerticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween, verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            identity(Modifier)
            if (actions != null) FlowRow(verticalArrangement = Arrangement.spacedBy(4.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                actions()
            }
        }
    }
}

@Composable
private fun TranscriptAudioLine(
    text: AnnotatedString, clock: String?, target: TranscriptAudio, player: TranscriptPlayer,
    speaker: String = "", named: Boolean = false, matches: List<IntRange> = emptyList(),
    onLocated: (() -> Unit)? = null, backup: PhoneLine? = null,
) {
    val key = backup?.key ?: target.key
    val loading = player.fetching == key
    val playing = !loading && player.playing == key
    val failure = player.problem?.takeIf { it.first == key }?.second
    val mark = feedbackProgress(playing, Motion.quick(), "playingLine")
    val paper = tacitColors.accentContainer
    val label = uiStrings().text(when {
        loading -> R.string.backup_line_cancel
        playing -> R.string.transcript_stop_audio
        failure != null -> R.string.backup_line_retry
        backup?.fromArchive == true -> R.string.archive_line_listen
        backup != null -> R.string.backup_line_listen
        else -> R.string.transcript_play_audio
    })
    Column(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).drawBehind {
            if (mark.value > 0f) {
                val pad = 8.dp.toPx()
                drawRoundRect(paper, Offset(-pad, -pad), Size(size.width + 2 * pad, size.height + 2 * pad),
                    cornerRadius = CornerRadius(10.dp.toPx()), alpha = mark.value)
            }
        }.clickable(LocalContentActive.current, label, Role.Button) {
            if (backup == null) player.toggle(target) else player.toggleBackup(backup)
        },
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (backup == null) TranscriptByline(speaker, clock, named, playing)
        else TranscriptByline(speaker, clock, named) {
            Text(label, style = MaterialTheme.typography.bodySmall, color = tacitColors.accent, fontWeight = FontWeight.Medium)
        }
        // No changes to the annotated text, spelling links or search offsets while the player advances.
        TranscriptWords(text, matches = matches, onLocated = onLocated)
        if (failure != null) DisableSelection {
            Caption(uiStrings().text(failure), color = if (failure == R.string.backup_line_offline || failure == R.string.archive_line_offline)
                tacitColors.muted else tacitColors.attention)
        }
    }
}

@Composable
internal fun TranscriptWords(
    text: String, modifier: Modifier = Modifier, matches: List<IntRange> = emptyList(), onLocated: (() -> Unit)? = null,
) = TranscriptWords(AnnotatedString(text), modifier, matches, onLocated)

@Composable
internal fun TranscriptWords(
    text: AnnotatedString, modifier: Modifier = Modifier, matches: List<IntRange> = emptyList(),
    onLocated: (() -> Unit)? = null,
) {
    if (matches.isEmpty()) {
        ReadingText(text, modifier)
        return
    }
    val mark = tacitColors.searchMark
    val annotated = remember(text, matches, mark) {
        buildAnnotatedString {
            append(text)
            matches.forEach { addStyle(mark, it.first, it.last + 1) }
        }
    }
    if (onLocated == null) {
        ReadingText(annotated, modifier)
        return
    }
    val requester = remember { BringIntoViewRequester() }
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val located = rememberUpdatedState(onLocated)
    val active = LocalContentActive.current
    // Ask for room below the line so the match lands in the upper part of the screen, not on its bottom edge.
    val below = LocalWindowInfo.current.containerSize.height * 0.6f
    val laidOut = bounds != null
    LaunchedEffect(active, laidOut) {
        if (!active || !laidOut) return@LaunchedEffect
        withFrameNanos { }
        val line = bounds ?: return@LaunchedEffect
        requester.bringIntoView(line.copy(bottom = line.bottom + below))
        located.value()
    }
    ReadingText(
        annotated, modifier.bringIntoViewRequester(requester),
        onTextLayout = { layout: TextLayoutResult ->
            // A long turn can wrap far below its speaker label. Bring the line containing the phrase into view.
            val line = layout.getLineForOffset(matches.first().first)
            bounds = Rect(0f, layout.getLineTop(line), layout.size.width.toFloat(), layout.getLineBottom(line))
        },
    )
}
