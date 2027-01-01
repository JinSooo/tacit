package top.jinso.tacit.ui

import android.content.Context
import android.text.format.Formatter
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.produceIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.LocalTranscription
import top.jinso.tacit.audio.OfflineStorageWorker
import top.jinso.tacit.audio.PreciseModelPreview
import top.jinso.tacit.audio.PublishedAudioPreview
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.LocalStorageKind
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.data.localStorageUsage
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
    val cleanup by audio.cleanupProblem.collectAsState()
    var confirm by remember(cleanup) { mutableStateOf<PublishedAudioPreview?>(null) }
    val preparing by audio.modelPreparation.collectAsState()
    val model by rememberPreciseModelPreview(resumed, refresh, preparing.busy, audio::preciseModelPreview)
    // Prefetch and offline compaction can change the files without advancing the timeline.
    val cacheChanges = remember(app) {
        combine(app.sync.timelineSnapshots, app.sync.originalRevision, OfflineStorageWorker.changes) { _, _, _ -> Unit }.conflate()
    }
    val cache by rememberStorageRead(cacheChanges, refresh) { app.sync.timelineCacheUsage() }
    val recordings by rememberStorageRead(audio.changes, refresh) {
        withContext(Dispatchers.IO) { audio.publishedAudioPreview().get() }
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

    val storageRefreshes = remember(audio, cacheChanges) {
        localStorageRefreshes(audio.changes, cacheChanges, LocalTranscription.maintenanceChanges)
    }
    LocalStorageSection(app, refresh, preparing.busy, storageRefreshes) { app.recentOperations.record(DiagnosticButton.RETRY) }

    val cacheUsage = cache?.getOrNull()
    val audioPreview = recordings?.getOrNull()
    val precise = model?.getOrNull()
    // Only what can actually be cleared gets a row; with nothing to clear, one line says so.
    val showCache = cache == null || cache?.isFailure == true || cacheUsage?.canClear == true
    val showModel = !preparing.busy && (model?.isFailure == true || precise != null)
    val showAudio = cleanup != null || recordings == null || recordings?.isFailure == true || (audioPreview?.bytes ?: 0L) > 0L
    if (!showCache && !showAudio && !showModel && model != null) {
        SettingsEmpty(PhIcons.Broom, strings.text(R.string.nothing_to_free))
        return
    }
    CleanupOptions {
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
        if (showCache && showModel) GroupDivider()
        if (showModel) PreciseModelCleanup(precise, busy, retry = {
            app.recentOperations.record(DiagnosticButton.RETRY)
            refresh++
        }) { shown ->
            reclaim { withContext(Dispatchers.IO) { audio.releasePreciseModel(shown).get() } }
        }
        if ((showCache || showModel) && showAudio) GroupDivider()
        if (cleanup != null) {
            SettingsRow(strings.text(R.string.transcribed_recordings), status = strings.text(R.string.audio_cleanup_wait))
        } else if (showAudio) SettingsRow(strings.text(R.string.transcribed_recordings), status = strings.text(R.string.audio_cleanup_hint),
            value = audioPreview?.bytes?.let(::size)) {
            if (recordings?.isFailure == true) TextAction(strings.text(R.string.retry), {
                app.recentOperations.record(DiagnosticButton.RETRY)
                refresh++
            }, enabled = !busy, color = tacitColors.accent)
            else if ((audioPreview?.bytes ?: 0L) > 0L) {
                TextAction(strings.text(R.string.delete), { confirm = audioPreview }, enabled = !busy, color = tacitColors.attention)
            }
        }
        if (busy || cache == null || model == null || recordings == null) ProgressLine()
    }

    confirm?.let { preview ->
        TacitDialog(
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

@Composable
private fun CleanupOptions(content: @Composable ColumnScope.() -> Unit) {
    SettingsSection {
        GroupLabel(uiStrings().text(R.string.space_cleanup_available))
        GroupCard(content = content)
    }
}

/** State flows supply the initial read. Keep one pending change during a scan and its cooldown.
 * Recheck after a quiet interval for writes without a signal, such as an in-progress download. */
internal fun localStorageRefreshes(
    vararg changes: Flow<*>, cooldownMillis: Long = 2_000L, recheckMillis: Long = 30_000L,
): Flow<Unit> = flow {
    coroutineScope {
        val pending = combine(*changes) { Unit }.conflate().produceIn(this)
        pending.receive()
        while (true) {
            emit(Unit)
            delay(cooldownMillis)
            withTimeoutOrNull(recheckMillis - cooldownMillis) { pending.receive() }
        }
    }
}

// A manual refresh or quick re-entry can cancel an old scan while it is still inside a file stat.
private val storageScan = Mutex()

@Composable
private fun <T> rememberStorageRead(
    changes: Flow<*>, vararg keys: Any?, read: suspend () -> T,
): State<Result<T>?> {
    val lifecycle = (LocalActivity.current as? LifecycleOwner)?.lifecycle
    val active = LocalContentActive.current
    return produceState<Result<T>?>(null, lifecycle, active, changes, *keys) {
        if (active) lifecycle?.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            if (value?.isFailure == true) value = null
            // Finish each read. Cancelling on every write can starve the page during a long sync.
            changes.collect { value = storageRead(read) }
        }
    }
}

/** The total is informational. Only the independent previews below can enable a cleanup action. */
@Composable
internal fun LocalStorageSection(
    context: Context, refresh: Int, preparing: Boolean, refreshes: Flow<Unit>, onRetry: () -> Unit,
) {
    var retry by remember { mutableIntStateOf(0) }
    var expanded by rememberSaveable { mutableStateOf(false) }
    val read by rememberStorageRead(refreshes, context, refresh, preparing, retry) {
        withContext(Dispatchers.IO) {
            storageScan.withLock { localStorageUsage(context.noBackupFilesDir) }
        }
    }
    val strings = uiStrings()
    val title = strings.text(R.string.local_storage_usage)
    val usage = read?.getOrNull()
    val rows = usage?.breakdown.orEmpty()
    fun size(bytes: Long) = Formatter.formatShortFileSize(context, bytes)
    GroupCard {
        if (read?.isFailure == true) {
            SettingsRow(title, status = strings.text(R.string.local_storage_unavailable), problem = true) {
                TextAction(strings.text(R.string.retry), { onRetry(); retry++ }, color = tacitColors.accent)
            }
        } else {
            SettingsRow(
                title, status = strings.text(R.string.local_storage_scope), value = usage?.bytes?.let(::size),
                expanded = expanded.takeIf { rows.isNotEmpty() }, itemCount = rows.size,
                onClick = if (rows.isEmpty()) null else ({ expanded = !expanded }),
            )
            if (usage == null) ProgressLine()
            Reveal(expanded && rows.isNotEmpty(), resize = true) {
                for ((kind, bytes) in rows) {
                    val label = when (kind) {
                        LocalStorageKind.MODELS -> R.string.local_storage_models
                        LocalStorageKind.HISTORY -> R.string.local_storage_history
                        LocalStorageKind.AUDIO -> R.string.local_storage_recordings
                        LocalStorageKind.IMPORTS -> R.string.local_storage_imports
                        LocalStorageKind.OTHER -> R.string.local_storage_other
                    }
                    GroupDivider()
                    SettingsRow(strings.text(label), value = size(bytes))
                }
            }
        }
    }
}

@Composable
internal fun rememberPreciseModelPreview(
    resumed: Int, refresh: Int, preparing: Boolean, read: () -> PreciseModelPreview?,
) = rememberStorageRead(LocalTranscription.maintenanceChanges, resumed, refresh, preparing) {
    withContext(Dispatchers.IO) { read() }
}

@Composable
internal fun PreciseModelCleanup(
    preview: PreciseModelPreview?, busy: Boolean, retry: () -> Unit, release: (PreciseModelPreview) -> Unit,
) {
    val strings = uiStrings()
    val context = LocalContext.current
    var confirm by remember(preview) { mutableStateOf(false) }
    val size = preview?.let { Formatter.formatFileSize(context, it.bytes) }
    SettingsRow(strings.text(R.string.precise_model), status = strings.text(R.string.precise_cleanup_hint), value = size) {
        if (preview == null) TextAction(strings.text(R.string.retry), retry, enabled = !busy, color = tacitColors.accent)
        else TextAction(strings.text(R.string.delete), { confirm = true }, enabled = !busy, color = tacitColors.attention)
    }
    if (confirm && preview != null) TacitDialog(
        onDismissRequest = { confirm = false },
        title = { Text(strings.text(R.string.confirm_precise_cleanup)) },
        text = { Text(strings.text(R.string.confirm_precise_cleanup_message, checkNotNull(size))) },
        dismissButton = { TextAction(strings.text(R.string.cancel), { confirm = false }) },
        confirmButton = { TextAction(strings.text(R.string.delete), {
            confirm = false
            release(preview)
        }, enabled = !busy, color = tacitColors.attention) },
    )
}

private suspend fun <T> storageRead(read: suspend () -> T): Result<T> = try {
    Result.success(read())
} catch (error: CancellationException) {
    throw error
} catch (error: Exception) {
    Result.failure(error)
}
