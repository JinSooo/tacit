package top.jinso.tacit.ui

import top.jinso.tacit.ui.components.PhIcons

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.RetainedUtterance
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.TranscriptTurn
import top.jinso.tacit.core.transcriptClockPrefix

internal class TranscriptPlayer(
    val playing: String?,
    val now: Long,
    val toggle: (TranscriptAudio) -> Unit,
    val stop: () -> Unit,
) {
    fun available(utterance: RetainedUtterance): Boolean = utterance.expiresAt?.let { now < it } != false
}

@Composable
internal fun rememberTranscriptPlayer(
    audio: AudioController,
    details: List<TranscriptDetail>,
    notify: (String) -> Unit,
): TranscriptPlayer {
    val owner = remember { Any() }
    val lifecycle = (LocalActivity.current as? LifecycleOwner)?.lifecycle
    val active = LocalContentActive.current
    val playing by audio.playingSpeaker.collectAsState()
    val scope = rememberCoroutineScope()
    val unavailable = uiStrings().text(R.string.transcript_audio_unavailable)
    var action by remember { mutableIntStateOf(0) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    val stop = {
        action++
        audio.stopTranscriptPlayback(owner)
    }
    DisposableEffect(lifecycle, active) {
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
        if (active && lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == true) {
            val ticket = ++action
            val playback = audio.playTranscript(target, owner)
            scope.launch {
                val failed = withContext(Dispatchers.IO) { runCatching { playback.get() }.isFailure }
                if (failed && action == ticket) notify(unavailable)
            }
        }
    }, stop = stop)
}

/** A synced clock is a wall time in the original transcript, not an offset from the record start. */
internal fun transcriptClockLabel(line: String): String? {
    val clock = transcriptClockPrefix.find(line.trimStart())?.value?.substring(1, 9) ?: return null
    return clock.takeIf { it.substring(0, 2) <= "23" && it[3] <= '5' && it[6] <= '5' }
}

/** A conversation another device recorded: the reading version, without playback. */
@Composable
internal fun ReadOnlyConversation(paragraphs: List<ConversationParagraph>, truncated: Boolean = false) =
    ReadableParagraphs(paragraphs, emptyMap(), null, truncated)

@Composable
internal fun TranscriptReading(detail: TranscriptDetail, player: TranscriptPlayer?) {
    val paragraphs = remember(detail) { detail.paragraphs() }
    ReadableParagraphs(paragraphs, if (player == null) emptyMap() else detail.audio.filterValues(player::available), player)
}

@Composable
private fun ReadableParagraphs(
    paragraphs: List<ConversationParagraph>, audio: Map<Int, RetainedUtterance>, player: TranscriptPlayer?,
    truncated: Boolean = false,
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
) {
    val source = turn.sourceLines
    val single = source.singleOrNull()?.let(audio::get)
    // Unlabelled lines may already include their literal clock. Keep their text and search offsets intact.
    val firstClock = if (turn.line.speaker.isEmpty() && transcriptClockPrefix.containsMatchIn(turn.line.text)) null
        else clock(source.first())
    if (single != null && player != null) {
        TranscriptAudioLine(text, firstClock, single.audio, player, turn.line.speaker, namedSpeaker, matches, onLocated)
        return
    }
    var expanded by rememberSaveable { mutableStateOf(false) }
    val canExpand = source.size > 1 && player != null && source.any(audio::containsKey)
    val label = if (canExpand) uiStrings().text(if (expanded) R.string.transcript_hide_lines else R.string.transcript_show_lines) else null
    val toggle = if (label == null) Modifier else Modifier.clickable(LocalContentActive.current, label, Role.Button) {
        if (expanded && player != null && source.any { audio[it]?.audio?.key == player.playing }) player.stop()
        expanded = !expanded
    }
    Column {
        Column(Modifier.fillMaxWidth().then(toggle), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            TranscriptByline(turn.line.speaker, firstClock, namedSpeaker) {
                if (label != null) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(label, color = tacitColors.accent, style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium)
                        ExpandChevron(expanded, tacitColors.accent)
                    }
                }
                speakerAction?.invoke()
            }
            TranscriptWords(text, matches = matches, onLocated = onLocated)
        }
        if (canExpand) Reveal(expanded) {
            ActiveScope(expanded) {
                Column(Modifier.padding(start = 12.dp, top = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    for (index in source) {
                        val line = lines[index].text
                        val target = audio[index]
                        if (target != null) TranscriptAudioLine(AnnotatedString(line), clock(index), target.audio, player)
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
    actions: @Composable () -> Unit = {},
) {
    DisableSelection {
        FlowRow(
            Modifier.fillMaxWidth(), itemVerticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = if (playing != null && speaker.isNotBlank()) Arrangement.SpaceBetween else Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            TranscriptSpeaker(speaker, named)
            if (clock != null || playing != null) Row(
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (playing != null) {
                    val label = uiStrings().text(if (playing) R.string.transcript_stop_audio else R.string.transcript_play_audio)
                    Icon(
                        if (playing) PhIcons.Stop else PhIcons.Play, label,
                        Modifier.size(28.dp).background(if (playing) tacitColors.accent else tacitColors.fill, CircleShape)
                            .padding(5.dp),
                        tint = if (playing) tacitColors.onAccent else tacitColors.ink,
                    )
                }
                if (clock != null) Text(clock, style = clockStyle,
                    color = when (playing) {
                        true -> tacitColors.accent
                        false -> tacitColors.readingBody
                        null -> tacitColors.muted
                    },
                    fontWeight = if (playing == null) FontWeight.Normal else FontWeight.Medium)
            }
            actions()
        }
    }
}

@Composable
private fun TranscriptAudioLine(
    text: AnnotatedString, clock: String?, target: TranscriptAudio, player: TranscriptPlayer,
    speaker: String = "", named: Boolean = false, matches: List<IntRange> = emptyList(),
    onLocated: (() -> Unit)? = null,
) {
    val playing = player.playing == target.key
    val label = uiStrings().text(if (playing) R.string.transcript_stop_audio else R.string.transcript_play_audio)
    Column(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(LocalContentActive.current, label, Role.Button) {
            player.toggle(target)
        },
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        TranscriptByline(speaker, clock, named, playing)
        // Keep spelling links and search hits above the playback mark, at their original offsets.
        val words = if (playing) {
            val mark = SpanStyle(background = tacitColors.accentContainer)
            buildAnnotatedString { withStyle(mark) { append(text) } }
        } else text
        TranscriptWords(words, matches = matches, onLocated = onLocated)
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
        Text(text, modifier, color = tacitColors.readingBody, style = readingStyle(text))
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
        Text(annotated, modifier, color = tacitColors.readingBody, style = readingStyle(text))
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
    Text(
        annotated, modifier.bringIntoViewRequester(requester), color = tacitColors.readingBody, style = readingStyle(text),
        onTextLayout = { layout: TextLayoutResult ->
            // A long turn can wrap far below its speaker label. Bring the line containing the phrase into view.
            val line = layout.getLineForOffset(matches.first().first)
            bounds = Rect(0f, layout.getLineTop(line), layout.size.width.toFloat(), layout.getLineBottom(line))
        },
    )
}
