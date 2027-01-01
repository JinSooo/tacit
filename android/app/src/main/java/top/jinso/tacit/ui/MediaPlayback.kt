package top.jinso.tacit.ui

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.SurfaceTexture
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.view.Surface
import android.view.TextureView
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.media.ImportedDataSource
import top.jinso.tacit.media.MediaBytes
import top.jinso.tacit.media.MediaItem
import top.jinso.tacit.media.MediaKind
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.ProgressLine
import top.jinso.tacit.ui.components.ReadRetryRow
import java.util.Locale

internal fun mediaClock(ms: Long): String {
    val seconds = ms.coerceAtLeast(0) / 1000
    return if (seconds < 3600) String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60)
    else String.format(Locale.ROOT, "%d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60)
}

/** Only the playhead belongs to the open detail. A new player always starts paused. */
internal class MediaSession(val target: MediaTarget) {
    private var playhead: MutableLongState? = null

    fun newPlayhead(item: MediaItem): MutableLongState {
        require(item.id == target.id)
        // Copy the last position so late callbacks can only move the outgoing player.
        val start = playhead?.longValue ?: target.cue?.let { item.cues.getOrNull(it) }?.atMs ?: 0
        return mutableLongStateOf(start).also { playhead = it }
    }
}

internal class MediaPlayback(private val item: MediaItem, session: MediaSession) {
    var position by session.newPlayhead(item)
        private set
    var duration by mutableLongStateOf(item.durationMs ?: 0)
        private set
    var playing by mutableStateOf(false)
        private set
    var prepared by mutableStateOf(false)
        private set
    var failed by mutableStateOf(false)
        private set
    var ratio by mutableFloatStateOf(16f / 9f)
        private set
    val video = item.kind == MediaKind.VIDEO
    private var manager: AudioManager? = null
    private val attributes by lazy {
        AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(if (video) AudioAttributes.CONTENT_TYPE_MOVIE else AudioAttributes.CONTENT_TYPE_SPEECH).build()
    }
    private val focus by lazy {
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes).setOnAudioFocusChangeListener { if (it < 0) pause() }.build()
    }
    private var player: MediaPlayer? = null
    private var surface: Surface? = null

    suspend fun connect(context: Context, open: (String) -> MediaBytes) {
        manager = context.getSystemService(AudioManager::class.java)
        val media = try { MediaPlayer() } catch (_: Exception) { fail(); return }
        var data: ImportedDataSource? = null
        try {
            media.setAudioAttributes(attributes)
            media.setOnErrorListener { source, _, _ ->
                if (player === source) fail()
                true
            }
            media.setOnCompletionListener {
                if (player !== it || failed) return@setOnCompletionListener
                playing = false
                position = duration
                manager?.abandonAudioFocusRequest(focus)
            }
            media.setOnVideoSizeChangedListener { _, width, height ->
                if (width > 0 && height > 0) ratio = width.toFloat() / height
            }
            media.setOnPreparedListener {
                if (player == it && !failed) {
                    runCatching {
                        duration = it.duration.toLong().takeIf { time -> time > 0 } ?: duration
                        prepared = true
                        if (video || position > 0) seek(position)
                    }.onFailure { fail() }
                }
            }
            withContext(Dispatchers.IO) {
                val source = ImportedDataSource(open(item.id))
                data = source
                media.setDataSource(source)
            }
            player = media
            if (video) media.setSurface(surface)
            media.prepareAsync()
            awaitCancellation()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            fail()
        } finally {
            player = null
            prepared = false
            media.release()
            data?.close()
            manager?.abandonAudioFocusRequest(focus)
        }
    }

    fun display(next: Surface?) {
        runCatching { player?.setSurface(next) }.onFailure { fail() }
        surface?.release()
        surface = next
        if (prepared && !playing && next != null) seek(position)
    }

    fun pause() {
        if (!playing) return
        playing = false
        runCatching {
            player?.let {
                it.pause()
                // A rotation can arrive between two periodic updates.
                if (!failed) readPosition(it)
            }
        }.onFailure { failed = true }
        manager?.abandonAudioFocusRequest(focus)
    }

    fun play(from: Long? = null) {
        if (!prepared || failed) return
        try {
            if (manager?.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                fail()
                return
            }
            if (from != null) seek(from) else if (duration > 0 && position >= duration) seek(0)
            if (!failed) {
                player?.start()
                playing = true
            }
        } catch (_: Exception) { fail() }
    }

    fun seek(at: Long) {
        if (failed) return
        position = if (duration > 0) at.coerceIn(0, duration) else at.coerceAtLeast(0)
        runCatching { player?.seekTo(position, MediaPlayer.SEEK_CLOSEST) }.onFailure { fail() }
    }

    private fun readPosition(media: MediaPlayer) {
        val at = media.currentPosition
        if (at >= 0) position = at.toLong()
    }

    fun refresh() {
        if (playing) runCatching { player?.let(::readPosition) }.onFailure { fail() }
    }

    internal fun fail() {
        failed = true
        prepared = false
        if (playing) pause() else manager?.abandonAudioFocusRequest(focus)
    }
}

@Composable
internal fun rememberMediaPlayback(app: TacitApp, item: MediaItem, session: MediaSession, attempt: Int): MediaPlayback {
    val player = remember(session, attempt) { MediaPlayback(item, session) }
    val owner = LocalActivity.current as LifecycleOwner
    val active = LocalContentActive.current
    if (active && !player.failed) {
        LaunchedEffect(player) { player.connect(app, app.media::open) }
        DisposableEffect(owner, player) {
            val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_PAUSE) player.pause() }
            val unplugged = object : BroadcastReceiver() {
                override fun onReceive(context: Context, intent: Intent) = player.pause()
            }
            owner.lifecycle.addObserver(observer)
            ContextCompat.registerReceiver(app, unplugged, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED)
            onDispose {
                player.pause()
                owner.lifecycle.removeObserver(observer)
                app.unregisterReceiver(unplugged)
            }
        }
        LaunchedEffect(player, player.playing) {
            while (player.playing) {
                delay(200)
                player.refresh()
            }
        }
    }
    return player
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PlaybackControls(player: MediaPlayback, modifier: Modifier, maxFrameHeight: Dp, retry: () -> Unit) {
    val strings = uiStrings()
    Column(modifier.fillMaxWidth().background(tacitColors.paper), horizontalAlignment = Alignment.CenterHorizontally) {
        if (player.failed) {
            ReadRetryRow(strings.text(R.string.media_preview_failed), retry)
            return@Column
        }
        if (player.video) key(player) {
            AndroidView(factory = { context ->
                TextureView(context).apply {
                    surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                        override fun onSurfaceTextureAvailable(texture: SurfaceTexture, width: Int, height: Int) =
                            player.display(Surface(texture))
                        override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
                            player.display(null)
                            return true
                        }
                        override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, width: Int, height: Int) = Unit
                        override fun onSurfaceTextureUpdated(texture: SurfaceTexture) = Unit
                    }
                }
            }, modifier = Modifier.heightIn(max = maxFrameHeight).aspectRatio(player.ratio).background(Color.Black))
        }
        if (!player.prepared) {
            ProgressLine(Modifier.padding(vertical = 16.dp))
            return@Column
        }
        var dragging by remember(player) { mutableStateOf<Long?>(null) }
        val at = dragging ?: player.position
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            IconButton({ if (player.playing) player.pause() else player.play() }) {
                Icon(if (player.playing) PhIcons.Pause else PhIcons.Play,
                    strings.text(if (player.playing) R.string.media_pause else R.string.media_play),
                    tint = if (player.playing) tacitColors.accent else tacitColors.ink)
            }
            Text(mediaClock(at), style = clockStyle, color = tacitColors.muted)
            if (player.duration > 0) {
                val label = strings.text(R.string.media_position)
                Slider(at.toFloat().coerceIn(0f, player.duration.toFloat()), { dragging = it.toLong() },
                    modifier = Modifier.weight(1f).padding(horizontal = 8.dp).semantics { contentDescription = label },
                    thumb = { Box(Modifier.size(12.dp).background(tacitColors.accent, CircleShape)) },
                    track = { SliderDefaults.Track(it, Modifier.height(4.dp), thumbTrackGapSize = 0.dp, drawStopIndicator = null) },
                    onValueChangeFinished = { dragging?.let(player::seek); dragging = null },
                    valueRange = 0f..player.duration.toFloat())
                Text(mediaClock(player.duration), style = clockStyle, color = tacitColors.muted)
            }
        }
    }
}
