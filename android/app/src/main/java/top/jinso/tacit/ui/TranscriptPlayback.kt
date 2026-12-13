package top.jinso.tacit.ui

import top.jinso.tacit.ui.components.PhIcons

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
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
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.core.transcriptLine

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

@Composable
internal fun TranscriptReading(
    detail: TranscriptDetail, player: TranscriptPlayer, modifier: Modifier = Modifier,
    searchQuery: String? = null, onLocated: (() -> Unit)? = null,
) {
    val audio = detail.audio.filterValues(player::available)
    val turns = remember(detail.body, detail.relisten) { readableTranscriptTurns(detail.body, detail.relisten) }
    val highlights = remember(turns, searchQuery) {
        searchQuery?.let { query -> transcriptHighlights(turns.map { it.line }, query) }.orEmpty()
    }
    val first = highlights.keys.firstOrNull()
    val lines = remember(detail.body, audio.isNotEmpty()) {
        if (audio.isEmpty()) emptyList() else detail.body.lines().map(::transcriptLine)
    }
    SelectionContainer(modifier) {
        Column(verticalArrangement = Arrangement.spacedBy(if (audio.isEmpty()) 20.dp else 24.dp)) {
            turns.forEachIndexed { index, turn ->
                key(turn.sourceLines.first()) {
                    TranscriptTurnReading(turn, lines, audio, player, matches = highlights[index].orEmpty(),
                        onLocated = onLocated.takeIf { index == first })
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
    player: TranscriptPlayer,
    text: AnnotatedString = AnnotatedString(turn.line.text),
    matches: List<IntRange> = emptyList(),
    onLocated: (() -> Unit)? = null,
    speakerAction: (@Composable () -> Unit)? = null,
    namedSpeaker: Boolean = false,
) {
    val strings = uiStrings()
    val active = LocalContentActive.current
    val source = turn.sourceLines
    val single = source.singleOrNull()?.let(audio::get)
    var expanded by rememberSaveable { mutableStateOf(false) }
    val canExpand = source.size > 1 && source.any(audio::containsKey)
    Column {
        if (speakerAction == null) TranscriptSpeaker(turn.line.speaker, named = namedSpeaker)
        else Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TranscriptSpeaker(turn.line.speaker, named = namedSpeaker)
            speakerAction()
        }
        when {
            single != null -> TranscriptAudioLine(text, single.audio, player, matches, onLocated)
            canExpand -> {
                val label = strings.text(if (expanded) R.string.transcript_hide_lines else R.string.transcript_show_lines)
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(active, label, Role.Button) {
                        if (expanded && source.any { audio[it]?.audio?.key == player.playing }) player.stop()
                        expanded = !expanded
                    },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TranscriptWords(text, Modifier.weight(1f), matches, onLocated)
                    ExpandChevron(expanded, tacitColors.muted)
                }
                Reveal(expanded) {
                    ActiveScope(expanded) {
                        Column(Modifier.padding(start = 12.dp)) {
                            source.forEach { index ->
                                val line = lines[index].text
                                val target = audio[index]
                                if (target != null) TranscriptAudioLine(AnnotatedString(line), target.audio, player)
                                else Text(line, Modifier.padding(vertical = 8.dp), color = tacitColors.readingBody, style = readingTextStyle)
                            }
                        }
                    }
                }
            }
            else -> TranscriptWords(text, matches = matches, onLocated = onLocated)
        }
    }
}

@Composable
private fun TranscriptAudioLine(
    text: AnnotatedString, target: TranscriptAudio, player: TranscriptPlayer, matches: List<IntRange> = emptyList(),
    onLocated: (() -> Unit)? = null,
) {
    val playing = player.playing == target.key
    val label = uiStrings().text(if (playing) R.string.transcript_stop_audio else R.string.transcript_play_audio)
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(LocalContentActive.current, label, Role.Button) {
            player.toggle(target)
        },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Keep spelling links and search hits above the playback mark, at their original offsets.
        val words = if (playing) {
            val mark = SpanStyle(background = tacitColors.accentContainer)
            buildAnnotatedString { withStyle(mark) { append(text) } }
        } else text
        TranscriptWords(words, Modifier.weight(1f), matches, onLocated)
        Icon(if (playing) PhIcons.Stop else PhIcons.Play, label, Modifier.size(20.dp),
            tint = if (playing) tacitColors.accent else tacitColors.muted)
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
        Text(text, modifier, color = tacitColors.readingBody, style = readingTextStyle)
        return
    }
    val accent = tacitColors.accent
    val annotated = remember(text, matches, accent) {
        buildAnnotatedString {
            append(text)
            // Same mark as the search result list, readable in both themes.
            val style = SpanStyle(color = accent, background = accent.copy(alpha = 0.14f))
            matches.forEach { addStyle(style, it.first, it.last + 1) }
        }
    }
    if (onLocated == null) {
        Text(annotated, modifier, color = tacitColors.readingBody, style = readingTextStyle)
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
        annotated, modifier.bringIntoViewRequester(requester), color = tacitColors.readingBody, style = readingTextStyle,
        onTextLayout = { layout: TextLayoutResult ->
            // A long turn can wrap far below its speaker label. Bring the line containing the phrase into view.
            val line = layout.getLineForOffset(matches.first().first)
            bounds = Rect(0f, layout.getLineTop(line), layout.size.width.toFloat(), layout.getLineBottom(line))
        },
    )
}
