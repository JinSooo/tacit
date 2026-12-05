package top.jinso.tacit.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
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
import top.jinso.tacit.core.readableTranscript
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
internal fun TranscriptReading(detail: TranscriptDetail, player: TranscriptPlayer, modifier: Modifier = Modifier) {
    val audio = detail.audio.filterValues(player::available)
    if (audio.isEmpty()) {
        Box(modifier) { ReadingBody(readableTranscript(detail.body), transcript = true) }
        return
    }
    val turns = remember(detail.body) { readableTranscriptTurns(detail.body) }
    val lines = remember(detail.body) { detail.body.lines().map(::transcriptLine) }
    val strings = uiStrings()
    val active = LocalContentActive.current
    SelectionContainer(modifier) {
        Column(verticalArrangement = Arrangement.spacedBy(24.dp)) {
            turns.forEach { turn ->
                key(turn.sourceLines.first()) {
                    val source = turn.sourceLines
                    val single = source.singleOrNull()?.let(audio::get)
                    var expanded by rememberSaveable { mutableStateOf(false) }
                    val canExpand = source.size > 1 && source.any(audio::containsKey)
                    Column {
                        TranscriptSpeaker(turn.line.speaker)
                        when {
                            single != null -> TranscriptAudioLine(turn.line.text, single.audio, player)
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
                                    Text(turn.line.text, Modifier.weight(1f), color = tacitColors.readingBody, style = readingTextStyle)
                                    ExpandChevron(expanded, tacitColors.muted)
                                }
                                Reveal(expanded) {
                                    ActiveScope(expanded) {
                                        Column(Modifier.padding(start = 12.dp)) {
                                            source.forEach { index ->
                                                val text = lines[index].text
                                                val target = audio[index]
                                                if (target != null) TranscriptAudioLine(text, target.audio, player)
                                                else Text(text, Modifier.padding(vertical = 8.dp), color = tacitColors.readingBody, style = readingTextStyle)
                                            }
                                        }
                                    }
                                }
                            }
                            else -> Text(turn.line.text, color = tacitColors.readingBody, style = readingTextStyle)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TranscriptAudioLine(text: String, target: TranscriptAudio, player: TranscriptPlayer) {
    val playing = player.playing == target.key
    val label = uiStrings().text(if (playing) R.string.transcript_stop_audio else R.string.transcript_play_audio)
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(LocalContentActive.current, label, Role.Button) {
            player.toggle(target)
        },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(text, Modifier.weight(1f), color = tacitColors.readingBody, style = readingTextStyle)
        Icon(if (playing) Icons.Outlined.Stop else Icons.Outlined.PlayArrow, label, Modifier.size(20.dp),
            tint = if (playing) tacitColors.accent else tacitColors.muted)
    }
}
