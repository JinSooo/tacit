package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import android.text.format.Formatter
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.padding
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.PublishedAudioPreview
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.sync.TimelineCacheUsage
import top.jinso.tacit.ui.components.*

@Composable
internal fun FreeSpaceSettings(app: TacitApp, resumed: Int, notify: (String) -> Unit) {
    val audio = remember(app) { AudioController(app) }
    val strings = uiStrings()
    val context = LocalContext.current
    fun size(bytes: Long) = Formatter.formatShortFileSize(context, bytes)
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    var confirm by remember { mutableStateOf<PublishedAudioPreview?>(null) }
    val cache by produceState<Result<TimelineCacheUsage>?>(null, app, resumed, refresh) {
        app.sync.timelineSnapshots.collectLatest {
            value = storageRead { app.sync.timelineCacheUsage() }
        }
    }
    val recordings by produceState<Result<PublishedAudioPreview>?>(null, audio, resumed, refresh) {
        audio.changes.collectLatest {
            value = storageRead { withContext(Dispatchers.IO) { audio.publishedAudioPreview().get() } }
        }
    }

    fun reclaim(action: suspend () -> ReclaimedSpace) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                val result = action()
                val message = when {
                    result.incomplete && result.bytes > 0L -> strings.text(R.string.space_partly_freed, size(result.bytes))
                    result.incomplete -> strings.text(R.string.operation_failed)
                    result.bytes > 0L -> strings.text(R.string.space_freed, size(result.bytes))
                    else -> strings.text(R.string.no_space_freed)
                }
                notify(message)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                notify(strings.text(R.string.operation_failed))
            } finally {
                refresh++
                busy = false
            }
        }
    }

    val cacheUsage = cache?.getOrNull()
    val audioPreview = recordings?.getOrNull()
    // Only what can actually be cleared gets a row; with nothing to clear, one line says so.
    val showCache = cache == null || cache?.isFailure == true || cacheUsage?.canClear == true
    val showAudio = recordings == null || recordings?.isFailure == true || (audioPreview?.bytes ?: 0L) > 0L
    if (!showCache && !showAudio) {
        Text(strings.text(R.string.nothing_to_free), Modifier.padding(horizontal = GroupTextInset),
            color = tacitColors.muted, style = readingTextStyle)
        return
    }
    GroupCard {
        if (showCache) SettingsRow(strings.text(R.string.timeline_cache), status = strings.text(R.string.timeline_cache_cleanup_hint),
            value = cacheUsage?.bytes?.let(::size)) {
            if (cache?.isFailure == true) TextAction(strings.text(R.string.retry), {
                app.recentOperations.record(DiagnosticButton.RETRY)
                refresh++
            }, enabled = !busy, color = tacitColors.accent)
            else if (cacheUsage?.canClear == true) {
                TextAction(strings.text(R.string.clear_cache), { reclaim { app.sync.discardTimelineCache() } }, enabled = !busy,
                    color = tacitColors.accent)
            }
        }
        if (showCache && showAudio) GroupDivider()
        if (showAudio) SettingsRow(strings.text(R.string.transcribed_recordings), status = strings.text(R.string.audio_cleanup_hint),
            value = audioPreview?.bytes?.let(::size)) {
            if (recordings?.isFailure == true) TextAction(strings.text(R.string.retry), {
                app.recentOperations.record(DiagnosticButton.RETRY)
                refresh++
            }, enabled = !busy, color = tacitColors.accent)
            else if ((audioPreview?.bytes ?: 0L) > 0L) {
                TextAction(strings.text(R.string.delete), { confirm = audioPreview }, enabled = !busy, color = tacitColors.attention)
            }
        }
        if (busy || cache == null || recordings == null) ProgressLine()
    }

    confirm?.let { preview ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(strings.text(R.string.confirm_audio_cleanup)) },
            text = { Text(strings.text(R.string.confirm_audio_cleanup_message, size(preview.bytes))) },
            confirmButton = { TextAction(strings.text(R.string.delete), {
                confirm = null
                reclaim { withContext(Dispatchers.IO) { audio.reclaimPublishedAudio(preview).get() } }
            }, color = tacitColors.attention) },
            dismissButton = { TextAction(strings.text(R.string.cancel), { confirm = null }) },
        )
    }
}

private suspend fun <T> storageRead(read: suspend () -> T): Result<T> = try {
    Result.success(read())
} catch (error: CancellationException) {
    throw error
} catch (error: Exception) {
    Result.failure(error)
}
