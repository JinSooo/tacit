package top.jinso.tacit.ui

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.media.*
import top.jinso.tacit.ui.components.*

@Composable
internal fun MediaDetail(
    app: TacitApp, session: MediaSession, saved: List<MediaItem>?, back: () -> Unit, notify: (String) -> Unit,
    select: (MediaTarget) -> Unit, delete: (String) -> Unit,
) {
    val s = uiStrings()
    val format = uiFormat()
    val scope = rememberCoroutineScope()
    val target = session.target
    val item = saved?.firstOrNull { it.id == target.id }
    if (item == null) {
        Column {
            PageBar("", back)
            if (saved == null) ProgressLine() else Text(s.text(R.string.media_removed), Modifier.padding(20.dp))
        }
        return
    }
    val batch = item.batch
    val files = remember(saved, batch.groupId) { saved.filter { it.batch.groupId == batch.groupId } }
    val index = files.indexOfFirst { it.id == item.id }
    var confirm by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    val cue = target.cue?.let { item.cues.getOrNull(it) }
    val player = if (item.kind == MediaKind.IMAGE) null else rememberMediaPlayback(app, item, session, attempt)
    fun choose(at: Int) {
        val next = files[at]
        val match = next.cues.indexOfFirst { target.query.isNotBlank() && it.text.contains(target.query, ignoreCase = true) }
        select(MediaTarget(next.id, target.query, match.takeIf { it >= 0 }))
    }
    Column(Modifier.fillMaxSize()) {
        PageBar(if (files.size > 1) s.text(R.string.media_count_position, index + 1, files.size) else "", back) {
            if (files.size > 1) {
                IconButton({ choose(index - 1) }, enabled = index > 0) {
                    Icon(PhIcons.Previous, s.text(R.string.media_previous))
                }
                IconButton({ choose(index + 1) }, enabled = index < files.lastIndex) {
                    Icon(PhIcons.Next, s.text(R.string.media_next))
                }
            }
        }
        if (player != null) BoxWithConstraints(Modifier.fillMaxWidth()) {
            PlaybackControls(player, Modifier.padding(horizontal = 20.dp), minOf(maxHeight * .34f, 280.dp)) { attempt++ }
        }
        val list = rememberLazyListState()
        LaunchedEffect(target) {
            if (target.cue != null && cue != null) list.scrollToItem(target.cue + 1)
        }
        LazyColumn(Modifier.fillMaxWidth().weight(1f), state = list,
            contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 8.dp, bottom = 24.dp)) {
            item(key = "heading") {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(markMedia(item.heading, target.query), Modifier.semantics { heading() },
                        color = tacitColors.ink, style = MaterialTheme.typography.headlineSmall)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                        if (batch.private) PrivacyLock()
                        Caption(s.text(item.kind.label))
                        Caption(format.dateAndClock(batch.savedAt, format.inAnotherYear(batch.savedAt)))
                        if (player?.failed == true) item.durationMs?.let { Caption(mediaClock(it)) }
                    }
                    if (item.heading != item.fileName) Text(markMedia(item.fileName, target.query),
                        style = MaterialTheme.typography.bodySmall, color = tacitColors.muted)
                    if (batch.body.isNotBlank()) ReadingText(markMedia(batch.body, target.query))
                    if (item.kind == MediaKind.IMAGE) MediaImage(app, item, attempt) { attempt++ }
                    if (item.state == MediaState.PROCESSING) Caption(s.text(item.statusLabel))
                    if (item.state.retry) {
                        Caption(s.text(item.statusLabel), color = tacitColors.attention)
                        TextAction(s.text(R.string.retry), {
                            scope.launch {
                                val failure = withContext(Dispatchers.IO) { runCatching { app.media.retry(item.id) }.isFailure }
                                if (failure) notify(s.text(R.string.save_failed))
                            }
                        }, color = tacitColors.accent)
                    }
                    if (item.kind == MediaKind.VIDEO) VideoWords(item, player)
                    if (item.cues.isNotEmpty()) Caption(s.text(if (item.kind == MediaKind.IMAGE) R.string.media_ocr else R.string.media_transcript), Modifier.padding(top = 16.dp))
                }
            }
            itemsIndexed(item.cues) { _, line ->
                val playing = player != null && player.playing && player.position >= line.atMs &&
                    player.position < (line.endMs ?: line.atMs + 2_000)
                val time = mediaClock(line.atMs)
                val action = if (player?.prepared == true) Modifier.clickable(role = Role.Button,
                    onClickLabel = s.text(R.string.media_seek, time)) { player.play(line.atMs) } else Modifier
                Column(Modifier.fillMaxWidth().then(action)
                    .then(if (playing) Modifier.background(tacitColors.accentContainer, MaterialTheme.shapes.small) else Modifier)
                    .heightIn(min = 48.dp).padding(vertical = 8.dp)) {
                    if (item.kind != MediaKind.IMAGE) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (player?.prepared == true) Icon(PhIcons.Play, null, Modifier.size(16.dp), tint = tacitColors.muted)
                        Text(time, style = clockStyle, color = tacitColors.muted)
                        if (line.kind == CueKind.OCR) Caption(s.text(R.string.media_ocr))
                    }
                    ReadingText(markMedia(line.text, target.query))
                }
            }
            item(key = "delete") {
                Box(Modifier.fillMaxWidth().padding(top = 32.dp), contentAlignment = Alignment.CenterEnd) {
                    TextAction(s.text(R.string.delete), { player?.pause(); confirm = true }, color = tacitColors.attention)
                }
            }
        }
    }
    if (confirm) TacitDialog(
        onDismissRequest = { confirm = false },
        title = { Text(s.text(R.string.media_delete_title, item.fileName)) },
        text = { Text(s.text(R.string.media_delete_body)) },
        dismissButton = { TextAction(s.text(R.string.cancel), { confirm = false }) },
        confirmButton = { TextAction(s.text(R.string.delete), { confirm = false; delete(item.id) }, color = tacitColors.attention) },
    )
}

// Do not hash an entire transcript as a Compose group key on every playback update.
// Reset the result before drawing new cues so old frame indices can never be used.
@Composable
internal fun rememberMediaMatches(item: MediaItem, linkedSpeech: Lazy<List<String>>? = null): List<SharedWords> {
    val result = remember(item.id, item.cues, linkedSpeech) { mutableStateOf(emptyList<SharedWords>()) }
    LaunchedEffect(result) {
        result.value = withContext(Dispatchers.Default) { sharedWords(item.cues, linkedSpeech?.value) }
    }
    return result.value
}

@Composable
private fun VideoWords(item: MediaItem, player: MediaPlayback?) = key(item.id) {
    val s = uiStrings()
    val matches = rememberMediaMatches(item)
    if (matches.isNotEmpty()) {
        var expanded by remember { mutableStateOf(false) }
        DetailLink(s.text(R.string.media_same_words), expanded, matches.size) { expanded = !expanded }
        if (expanded) for (match in matches) {
            Text(match.phrase, style = MaterialTheme.typography.bodyMedium)
            val frame = match.frameAtMs
            val voice = item.cues[match.speech].atMs
            FlowRow {
                TextAction(s.text(R.string.media_frame_at, mediaClock(frame)), { player?.play(frame) },
                    enabled = player?.prepared == true, color = tacitColors.accent)
                TextAction(s.text(R.string.media_voice_at, mediaClock(voice)), { player?.play(voice) },
                    enabled = player?.prepared == true, color = tacitColors.accent)
            }
        }
    }
}

@Composable
private fun markMedia(value: String, query: String) = with(tacitColors) {
    remember(value, query, searchMark) {
        buildAnnotatedString {
            append(value)
            if (query.isEmpty()) return@buildAnnotatedString
            var from = value.indexOf(query, ignoreCase = true)
            while (from >= 0) {
                addStyle(searchMark, from, from + query.length)
                from = value.indexOf(query, from + query.length, ignoreCase = true)
            }
        }
    }
}

@Composable
private fun MediaImage(app: TacitApp, item: MediaItem, attempt: Int, retry: () -> Unit) {
    val s = uiStrings()
    val image by key(item.id, attempt) {
        rememberLibraryRead(item.id, attempt) {
            try { app.media.open(item.id).use { it.decodeImage(2560) } }
            catch (failure: OutOfMemoryError) { throw IllegalStateException(failure) }
        }
    }
    val preview = image?.getOrNull()
    var expanded by remember { mutableStateOf(false) }
    when {
        image == null -> ProgressLine()
        preview == null -> ReadRetryRow(s.text(R.string.media_preview_failed), retry)
        else -> {
            Image(preview.asImageBitmap(), item.fileName, Modifier.fillMaxWidth().heightIn(max = 520.dp)
                .clickable(role = Role.Button, onClickLabel = s.text(R.string.media_expand)) { expanded = true },
                contentScale = ContentScale.Fit)
            if (expanded) LargeImage(preview, item.fileName) { expanded = false }
        }
    }
}

@Composable
private fun LargeImage(bitmap: Bitmap, name: String, close: () -> Unit) {
    Dialog(close, properties = DialogProperties(usePlatformDefaultWidth = false, securePolicy = SecureFlagPolicy.SecureOn)) {
        var zoom by remember { mutableFloatStateOf(1f) }
        var pan by remember { mutableStateOf(Offset.Zero) }
        Box(Modifier.fillMaxSize().background(tacitColors.paper)) {
            val gesture = rememberTransformableState { scale, delta, _ ->
                zoom = (zoom * scale).coerceIn(1f, 6f)
                pan = if (zoom == 1f) Offset.Zero else pan + delta
            }
            Image(bitmap.asImageBitmap(), name, Modifier.fillMaxSize().graphicsLayer {
                scaleX = zoom
                scaleY = zoom
                val x = size.width * (zoom - 1) / 2
                val y = size.height * (zoom - 1) / 2
                translationX = pan.x.coerceIn(-x, x)
                translationY = pan.y.coerceIn(-y, y)
            }.transformable(gesture).pointerInput(Unit) {
                detectTapGestures(onDoubleTap = { zoom = if (zoom == 1f) 2f else 1f; pan = Offset.Zero })
            })
            IconButton(close, Modifier.align(Alignment.TopEnd).background(tacitColors.paper, MaterialTheme.shapes.small)) {
                Icon(PhIcons.Close, uiStrings().text(R.string.close))
            }
        }
    }
}
