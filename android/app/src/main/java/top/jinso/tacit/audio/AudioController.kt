package top.jinso.tacit.audio

import org.json.JSONObject
import top.jinso.tacit.i18n.UiMessage
import top.jinso.tacit.R
import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.net.Uri
import android.os.Handler
import android.os.SystemClock
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.RecordingStopResult
import top.jinso.tacit.data.ReviewedRecordDeletion
import top.jinso.tacit.data.operationScope
import top.jinso.tacit.sources.Sources
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

internal const val STORED_CONVERSATION_TITLE = "对话记录"

/** The worker owns the deletion until it finishes, even when the screen stops waiting.
 * Release the reservation on a rejected submission as well as a failed initialization. */
internal fun <T> runAudioDeletion(onFinished: () -> Unit, submit: () -> CompletableFuture<T>): CompletableFuture<T> {
    val work = try { submit() } catch (failure: Throwable) {
        onFinished()
        throw failure
    }
    return work.whenComplete { _, _ -> onFinished() }.thenApply { it }
}

/** Runs on the deletion worker. Even a drain that just read the latest policy may be ahead of deleteSince. */
internal fun AudioDrainQueue.runScheduled(
    token: Long, writes: PendingAudioWrites, resume: () -> Unit,
    process: () -> Unit, onFinished: (restarted: Boolean) -> Unit,
) {
    // Keep the turn reserved while waiting so new captures and retries coalesce.
    val resumeAfterDeletion = {
        finish(token)
        resume()
    }
    // The first request after a restart can precede every new PCM write. Resolve a
    // failed clear before a long recognition pass monopolizes the only save worker.
    if (writes.deferDrain(resumeAfterDeletion) || writes.deferForClear(resumeAfterDeletion)) return
    try {
        process()
    } finally {
        // A request during processing also needs a fresh pass, even if no more recordings arrive.
        if (!writes.deferDrain(resumeAfterDeletion)) onFinished(finish(token))
    }
}

internal data class BackupCleanup(val pending: Boolean, val review: LongRange? = null, val keepForever: Boolean = false)
internal data class RecordDeletionResult(val count: Int, val audioProblem: AudioCleanupProblem? = null)

/** All futures run off main. Observe completion on the UI dispatcher. Never call Future.get on UI. */
class AudioController internal constructor(
    runtimeProvider: Lazy<AudioRuntime>,
    private val deleteHistoryAudio: (ReviewedRecordDeletion, (Set<String>) -> Unit) -> CompletableFuture<RecordDeletionResult?> =
        { review, withdraw -> runtimeProvider.value.deleteHistoryAudio(review, withdraw) },
) {
    constructor(context: Context) : this(lazy { AudioRuntime.get(context) })

    private val runtime by runtimeProvider
    internal val familiarVoices by lazy { FamiliarVoices(runtime) }
    internal val interview get() = runtime.interviews.state
    internal fun startInterview(keep: Boolean): Boolean {
        val mode = runCatching { runtime.context.getSystemService(AudioManager::class.java).mode }.getOrNull()
        if (mode != AudioManager.MODE_NORMAL || keep && !runtime.store.retentionIndexReady) return false
        return synchronized(runtime.control) {
            runtime.requested && runtime.recording && runtime.allowed() && !runtime.clearingAudio &&
                !runtime.storagePaused && !runtime.silenced && !runtime.playingOut && !runtime.microphoneYielded.get() &&
                !CallTrial.receiving && runtime.interviews.start(runtime.generation, keep)
        }
    }
    internal fun endInterview(id: String) = runtime.interviews.end(id)
    internal val packing get() = runtime.packing
    fun start(activity: Activity) = start(activity, restoring = false)

    internal fun resume(activity: Activity) = start(activity, restoring = true)

    private fun start(activity: Activity, restoring: Boolean) {
        check(!activity.isFinishing && !activity.isDestroyed &&
            ((activity as? LifecycleOwner)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED)
                ?: activity.hasWindowFocus())) { "请从可见页面启动录音" }
        check(activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) { "请先允许麦克风权限" }
        check(runtime.allowed()) { "录音未开启" }
        // Never runtime.lock on main: the worker can hold it for seconds (the one-time index migration).
        synchronized(runtime.control) {
            if (restoring && (!runtime.app.prefs.audioCaptureWanted || runtime.clearingAudio)) return
            if (runtime.requested) return
            check(!runtime.clearingAudio && !runtime.recording) { "录音正在停止，请稍后重试" }
            runtime.requested = true
            runtime.newSession()
            runtime.message = null
            runtime.processingProblem = null
            try {
                activity.startForegroundService(Intent(activity, AudioRecorderService::class.java)
                    .putExtra("generation", runtime.generation))
                runtime.changed()
            } catch (e: Exception) { runtime.requested = false; runtime.report(R.string.recording_start_failed); throw e }
        }
    }
    fun stop(discardPending: Boolean = false) {
        stopCaptureSession(retireSession(discardPending), discardPending)
    }

    private fun retireSession(discardPending: Boolean): Long = synchronized(runtime.control) {
        val token = runtime.generation
        runtime.interviews.interrupt(token)
        runtime.requested = false
        if (discardPending) runtime.newSession(discard = true)
        runtime.message = null
        runtime.processingProblem = null
        token
    }

    private fun stopCaptureSession(token: Long, discardPending: Boolean, clearingHistory: Boolean = false) {
        fun stopCapture() {
            // Wake a blocking read or retry even if the main thread is about to wait on disk.
            runtime.stopMicrophone?.invoke()
            val service = Intent(runtime.context, AudioRecorderService::class.java)
            runtime.context.stopService(service)
            if (android.os.Build.VERSION.SDK_INT >= 34) {
                if (clearingHistory) CallTrial.interruptForClear() else CallTrial.stopAll()
            }
        }
        try {
            if (discardPending) stopCapture()
            else {
                runtime.app.prefs.recordingIntent.stop(::stopCapture)
                clearRecordingResume(runtime.context)
                runtime.app.captureState.sourceChanged()
            }
        } finally {
            runtime.finishStoragePause(token)
            runtime.changed()
        }
    }

    internal fun stopWarning(): Int? = when (runtime.app.prefs.recordingIntent.stopResult) {
        RecordingStopResult.SAVED -> null
        RecordingStopResult.FENCED -> R.string.recording_stop_settings_failed
        RecordingStopResult.FAILED -> R.string.recording_stop_unconfirmed
        RecordingStopResult.START_FAILED -> R.string.recording_start_failed
        RecordingStopResult.START_UNCONFIRMED -> R.string.recording_start_unconfirmed
    }
    /** Bumps whenever recordings, voices or status change; pages re-read on it instead of polling. */
    val changes: StateFlow<Long> get() = runtime.changes
    val manualTranscriptions: StateFlow<Map<String, ManualTranscriptionStatus>> get() = runtime.manualTranscriptions
    internal val transcribing: StateFlow<String?> get() = runtime.transcribing
    internal val cleanupProblem: StateFlow<AudioCleanupProblem?> get() = runtime.cleanupProblem
    internal fun backupCleanup() = combine(changes, cleanupProblem, runtime.app.vault.changes) { _, problem, _ ->
        if (problem != null) BackupCleanup(true) else runtime.backupCleanup()
    }.flowOn(Dispatchers.IO)
    internal val retryTranscriptionRejected get() = runtime.retryTranscriptionRejected.asSharedFlow()
    internal fun state(): AudioState {
        val recording = runtime.recording
        val starting = runtime.requested && !recording
        val message = when {
            runtime.storagePaused -> R.string.recording_storage_paused
            starting -> runtime.startingMessage()
            else -> recordingStatus(recording, runtime.silenced && !CallTrial.receiving,
                runtime.playingOut && !CallTrial.receiving, if (recording) runtime.processingProblem else runtime.message)
        }
        return AudioState(recording, modelsReady(), message, runtime.store.saveGaps.pending, stopWarning(), starting)
    }
    internal fun dismissSaveGaps(seen: List<AudioSaveGap>) = runtime.read {
        synchronized(runtime.lock) { runtime.store.saveGaps.dismiss(seen) }
        runtime.changed()
    }
    internal fun modelsReady() = runtime.models.current() != null
    /** Wait for migrated settings without scanning or pruning recordings on every home row refresh. */
    internal fun savedRetentionDays() = runtime.savedRetentionDays()
    /** The phone's own retention (editable at any time, 0 = forever) and what is stored now. */
    internal fun retentionSettings() = runtime.retentionSettings()
    internal fun reviewRecording(roots: Set<String>) = runtime.readRecordings { local ->
        val store = runtime.store
        if (local.store !== store || !runtime.canEditRecording() || !store.canChangeRetention()) null
        else store.reviewRecording(roots, runtime.retentionDays(), System.currentTimeMillis(), runtime::canKeepRecord)
            ?.takeUnless { it.recording(runtime.activeCaptureRun, runtime.interviews.state.value?.id) }
            ?.let { review ->
                // A kept interview may also include untranscribed pieces not visible on this page.
                if (review.group == null) review else store.keptRecordings(review.days).firstOrNull { it == review }
            }
    }
    internal fun keptRecordings() = runtime.readRecordings { local ->
        if (local.store !== runtime.store || !runtime.canEditRecording() || !runtime.store.canChangeRetention()) emptyList()
        else {
            runtime.checkPlaybackRetention(local)
            local.store.keptRecordings(runtime.retentionDays()).filterNot { review ->
                review.recording(runtime.activeCaptureRun, runtime.interviews.state.value?.id)
            }
        }
    }
    internal fun changeRecordingRetention(review: RecordingReview, approvedRemoval: Boolean) = runtime.change {
        synchronized(runtime.lock) {
            if (!runtime.canEditRecording() || !runtime.store.canChangeRetention() ||
                review.recording(runtime.activeCaptureRun, runtime.interviews.state.value?.id) ||
                review.group != null && review.parts.any { it.session == review.group } &&
                runtime.store.dailyJournal.hasResidualFiles()) return@synchronized false
            val days = runtime.retentionDays()
            runtime.store.prune(days)
            runtime.store.changeRecordingRetention(review, days, runtime::canKeepRecord, approvedRemoval,
                commitIfCurrent = { write ->
                    synchronized(runtime.app.vault) {
                        runtime.canEditRecording() && days == runtime.retentionDays() && write()
                    }
                })
        }
    }
    internal fun retryClear() = runtime.retryClear()
    /** Completes once the one-time upgrade to phone-owned retention and "me" is durable; failures are not success. */
    internal fun ensureLocalAudioInitialized(): CompletableFuture<Unit> = runtime.read { runtime.requestRelisten() }
    internal fun hasLocalVoice() = runtime.readRecordings { it.queries.hasLocalVoice() }
    fun retentionDays(): Int = runtime.retentionDays()
    internal fun refreshRetainedAudio() = runtime.changed()
    internal data class TimelineAudio(
        val speakers: List<AudioSpeaker>, val hasLocalVoice: Boolean, val scenes: List<AudioConversation>,
        val oldestUnprocessedCapture: Long?,
        val conversationDeletePending: Boolean,
    )

    /** Resolve the pending deletion graph once for all the rows and voice prompts on this refresh. */
    internal fun timelineAudio(): CompletableFuture<TimelineAudio> = runtime.readRecordingsThen { local ->
        val speakers = local.queries.speakerListRead()
        val hasVoice = local.queries.hasLocalVoice()
        val scenes = conversations(local)
        // Unanalyzed PCM has no conversation to open yet. Never create a fake scene for it.
        val pending = if (runtime.retentionDays() <= 0) null else local.store.clips().asSequence().filter {
            microphoneClip(it) && it.keptGroup() == null && !it.optBoolean("analyzed") && it.transcriptionConversationId().isEmpty()
        }.minOfOrNull { it.getLong("start") }
        val unfinished = runtime.store.conversationDeletePending
        return@readRecordingsThen { TimelineAudio(speakers(), hasVoice, scenes, pending, unfinished) }
    }

    internal fun publishedAudioPreview() = runtime.read {
        synchronized(runtime.lock) {
            runtime.store.publishedAudioPreview(runtime.cleanupProtection(), runtime.app.vault::hasLocalAudioTranscript)
        }
    }
    internal fun reclaimPublishedAudio(preview: PublishedAudioPreview) = runtime.change {
        synchronized(runtime.lock) {
            runtime.playback.stopTranscript { it.usesClip(preview.clipIds::contains) }
            runtime.store.reclaimPublishedAudio(preview, runtime.cleanupProtection(), runtime.app.vault::hasLocalAudioTranscript)
        }
    }
    fun listClips(): CompletableFuture<List<AudioClip>> = runtime.readRecordings { it.queries.listClips() }
    fun listConversations(): CompletableFuture<List<AudioConversation>> = runtime.readRecordings(::conversations)
    private fun conversations(local: LocalRecordings) =
        local.queries.listConversations().also { runtime.reconcileManualStatusesLocked(true, local.ledger) }
    /**
     * Conversations from the transcript list alone (the index database's narrow transcript index), read on the
     * caller's thread so it never queues behind a cold index load or the one-time migration. Null once the full
     * index is loaded: [listConversations] is then as quick and complete.
     */
    internal fun conversationsBeforeIndex(): List<AudioConversation>? =
        runtime.store.transcriptsBeforeIndex()?.let(::transcriptConversations)
    fun conversationAudioAvailable(conversationId: String): CompletableFuture<Boolean> =
        runtime.readRecordings { it.queries.conversationAudioAvailable(conversationId) }
    fun transcribeConversation(conversationId: String, clipIds: Set<String>): CompletableFuture<Unit> =
        runtime.confirmConversation(conversationId, clipIds.toSet())
    fun retryConversationTranscription(conversationId: String): CompletableFuture<Unit> =
        runtime.retryConversation(conversationId)
    fun deleteConversationAudio(conversationId: String, clipIds: Set<String>): CompletableFuture<DeleteConversationAudioResult> =
        runtime.deleteConversationAudio(conversationId, clipIds.toSet())
    /** Permanently deletes this phone's recordings and their text from [from] until now. */
    fun deleteSince(from: Long): CompletableFuture<Unit> = runtime.deleteSince(from)
    fun restoreIgnoredCandidates(): CompletableFuture<Int> =
        runtime.restoreIgnoredCandidates()
    internal fun refineRecording(roots: Set<String>, allowDownload: Boolean) = runtime.preparePrecise(roots, allowDownload)
    internal fun usePrecise(allowDownload: Boolean) = runtime.preparePrecise(null, allowDownload)
    internal fun preciseModelPreview() = runtime.preciseModelPreview()
    internal fun releasePreciseModel(preview: PreciseModelPreview) = runtime.releasePreciseModel(preview)
    internal fun takeRefineResult(state: SpeechPreparationState) = runtime.preparation.takeRefineResult(state)
    internal fun transcriptDetails(records: Map<String, String>, includeAudio: Boolean = true) =
        runtime.readRecordings { local ->
            if (includeAudio) runtime.checkPlaybackRetention(local)
            local.ledger.renderDetails(records, runtime.voiceprint(), runtime.retentionDays(),
                hasPlayableRecord = runtime.app.vault::hasPlayableAudioTranscript, includeAudio = includeAudio).let { details ->
                if (!PHONE_RELISTEN_ENABLED || !includeAudio) details else details.mapValues { (root, detail) ->
                    detail.copy(relisten = runtime.app.vault.phoneRelistenLines(root))
                }
            }
        }
    fun macVoiceKnown(): CompletableFuture<Boolean> = runtime.read {
        synchronized(runtime.lock) { runtime.queries.macVoiceKnown() }
    }
    fun listSpeakers(includeIgnored: Boolean = false): CompletableFuture<List<AudioSpeaker>> =
        runtime.readRecordingsThen { it.queries.speakerListRead(includeIgnored) }
    internal fun namedSpeakerEvidence(): CompletableFuture<Map<String, Set<String>>> =
        runtime.read { runtime.namedSpeakerEvidence() }
    fun markMe(id: String): CompletableFuture<Unit> {
        runtime.invalidatePolicy()
        return runtime.changeRecordings { local ->
            local.ledger.markMe(id)
            // Confirm as soon as the voice is durable, even when hours of retained speech are eligible.
            runtime.schedule()
        }
    }
    internal fun unmarkMe(id: String): CompletableFuture<VoiceMarkUndo> {
        runtime.invalidatePolicy()
        return runtime.changeRecordings { local -> local.ledger.unmarkMe(id) }
    }
    internal fun undoUnmarkMe(undo: VoiceMarkUndo): CompletableFuture<Unit> {
        runtime.invalidatePolicy()
        return runtime.changeRecordings { local ->
            local.ledger.undoUnmarkMe(undo)
            runtime.schedule()
        }
    }
    fun renameSpeaker(id: String, name: String?): CompletableFuture<Unit> = runtime.changeRecordings { local ->
        local.ledger.rename(id, name)
    }
    fun setIgnored(id: String, ignored: Boolean): CompletableFuture<Unit> {
        runtime.invalidatePolicy()
        return runtime.changeRecordings { local -> local.ledger.ignore(id, ignored) }
    }
    fun ignore(id: String): CompletableFuture<Unit> = setIgnored(id, true)
    internal val modelPreparation get() = runtime.modelPreparation
    fun downloadModels(): CompletableFuture<Unit> = runtime.downloadModels()
    fun supportsNpu() = QnnCatalog.supported()
    fun accelerationUsingFallback() = runtime.accelerationFallback
    fun accelerationReady() = runtime.qnnModels.current() != null
    fun downloadAcceleration(): CompletableFuture<Unit> = runtime.downloadAcceleration()
    fun cancelModelDownload() = runtime.preparation.cancel()
    fun importModels(tree: Uri): CompletableFuture<Unit> = runtime.importModels { runtime.models.import(tree) }
    fun installStagedModels(): CompletableFuture<Unit> = runtime.importModels { runtime.models.installStaged() }
    fun prune(): CompletableFuture<Unit> = runtime.pruneExpiredAudio()
    /** Returns the number of clips needing confirmation, or zero after the new setting was saved. */
    internal fun saveLocalRetention(days: Int, approvedDeletions: Int = 0) =
        runtime.saveLocalRetention(days, approvedDeletions)
    /**
     * Removes recordings and voices, "me" included; already saved History is managed by Vault/UI separately.
     * Afterwards no pairing or sync can bring a seeded voice back; "me" can only be confirmed again on the phone.
     */
    fun clearAudio(): CompletableFuture<Unit> {
        synchronized(runtime.control) {
            check(!runtime.clearingAudio)
            runtime.clearingAudio = true
        }
        return runAudioDeletion(onFinished = {
            runtime.clearingAudio = false
            AudioRuntime.completedClears.update { it + 1 }
        }) {
            runtime.invalidatePolicy()
            runtime.change {
                var retired: Long? = null
                try {
                    synchronized(runtime.lock) {
                        try {
                            runtime.store.clear(runtime.generation, runtime.app.vault.pendingExplicitAudio()) {
                                // No effect on rejected clears. Fence before any files disappear.
                                runtime.playback.stop()
                                retired = retireSession(discardPending = true)
                            }
                        } finally {
                            if (runtime.store.clearOutcomeUnknown) {
                                // Stop this input, but keep its queued data until the commit is known.
                                runtime.waitForClearOutcome()
                                runtime.playback.stop()
                                retired = retireSession(discardPending = false)
                            }
                        }
                    }
                } finally {
                    // Android service calls must not hold the audio lock.
                    retired?.let { stopCaptureSession(it, discardPending = true, clearingHistory = true) }
                }
            }
        }
    }
    /** Commit the reviewed text and exact audio erasure work together. Null asks for a fresh review. */
    internal fun deleteAudioRecord(review: ReviewedRecordDeletion, withdraw: (Set<String>) -> Unit) =
        deleteHistoryAudio(review, withdraw)
    internal val playingSpeaker get() = runtime.playback.speaker
    fun playSample(id: String) = playPreview(id) { local, clips -> pickSpeakerSample(clips, id, local.store::exists) }

    fun playConversationSample(conversationId: String, clipIds: Set<String>): CompletableFuture<Unit> {
        val selected = clipIds.toSet()
        return playPreview(conversationPlaybackKey(conversationId), conversation = true) { local, clips ->
            local.ledger.conversationSample(conversationId, clips, selected)
        }
    }

    private fun playPreview(key: String, conversation: Boolean = false,
        pick: (LocalRecordings, List<JSONObject>) -> SpeakerSample?): CompletableFuture<Unit> {
        val request = runtime.playback.toggle(key) ?: return CompletableFuture.completedFuture(Unit)
        return runtime.readRecordingsThen { local ->
            val days = runtime.retentionDays()
            if (conversation) runtime.checkPlaybackRetention(local)
            val clips = local.previewClips(days, conversation)
            val span = requireNotNull(pick(local, clips)) { "试听已过保留期" }
            val clip = clips.first { it.audioClipId() == span.clipId }
            val deadline = if (conversation) clip.playbackDeadline(days) else AudioPolicy.expiresAt(clip.getLong("start"), days)
            val quiet = clip.isQuietReply()
            runtime.playback.selectClip(request, span.clipId, span.tail?.clipId)
            val pcm = span.read(local.store)
            return@readRecordingsThen {
                try {
                    if (quiet) pcm.raiseQuietPlayback()
                    runtime.play(request, pcm, deadline)
                } finally { pcm.fill(0f) }
            }
        }.whenComplete { _, error -> if (error != null) runtime.playback.finish(request) }
    }

    fun stopPlayback() = runtime.playback.stop()
    internal fun stopSamplePlayback() = runtime.playback.stopSample()
    internal fun stopTranscriptPlayback(owner: Any) = runtime.playback.stopOwned(owner)

    internal fun playInterview(part: RecordingPart, owner: Any): CompletableFuture<Unit> {
        val request = runtime.playback.toggle(part.playbackKey, owner) ?: return CompletableFuture.completedFuture(Unit)
        return runtime.readRecordings { local ->
            if (!runtime.playback.isActive(request)) return@readRecordings
            check(local.store === runtime.store && runtime.canEditRecording())
            runtime.playback.selectClip(request, part.id, null)
            val samples = requireNotNull(runtime.store.interviewSamples(part))
            try {
                synchronized(runtime.app.vault) {
                    check(runtime.canEditRecording())
                    runtime.play(request, samples)
                }
            } finally { samples.fill(0f) }
        }.whenComplete { _, error -> if (error != null) runtime.playback.finish(request) }
    }

    internal fun playTranscript(target: TranscriptAudio, owner: Any): CompletableFuture<Unit> {
        val request = runtime.playback.toggle(target.key, owner, target) ?: return CompletableFuture.completedFuture(Unit)
        return runtime.readRecordings { local ->
            if (!runtime.playback.isActive(request)) return@readRecordings
            val vault = runtime.app.vault
            runtime.checkPlaybackRetention(local)
            val retained = requireNotNull(local.ledger.playableUtterance(
                target, runtime.retentionDays(), vault::hasPlayableAudioTranscript,
            ))
            val all = local.store.pcm(target.clipId)
            val samples = try {
                local.store.joinAudio(all, target.startSample, target.endSample, target.continuation)
            } finally { all.fill(0f) }
            try {
                if (retained.quiet) samples.raiseQuietPlayback()
                synchronized(vault) {
                    // Start in the same critical section as a correction or withdrawal.
                    check(vault.hasPlayableAudioTranscript(target.clipId, target.recordId))
                    if (retained.processingExpiresAt?.let { System.currentTimeMillis() >= it } == true)
                        check(runtime.canKeepRecord(target.clipId, target.recordId))
                    runtime.play(request, samples, retained.expiresAt)
                }
            } finally { samples.fill(0f) }
        }.whenComplete { _, error ->
            if (error != null) {
                runtime.playback.finish(request)
                runtime.changed()
            }
        }
    }
}

/**
 * Every path waits for the upgrade and journal recovery. Unrestricted reads always settle the
 * queue. Capture, retention and the explicitly scoped local reader can proceed independently.
 */
internal class AudioStorageAccess(
    private val lock: Any,
    private val barrier: LocalAudioBarrier,
    private val store: EncryptedAudioStore,
    private val settings: LocalAudioSettings,
    private val afterPruneLocked: () -> Unit,
    private val erasePendingLocked: () -> Unit,
) {
    @Volatile var activityAudioPending = false
    val cleanupProblem = MutableStateFlow<AudioCleanupProblem?>(null)

    fun finishDeletionLocked() {
        if (!activityAudioPending) return
        try {
            erasePendingLocked()
        } catch (failure: Exception) {
            cleanupProblem.value = if (failure is UnknownAudioRange) AudioCleanupProblem.UNKNOWN_RANGE
                else AudioCleanupProblem.RETRY
            throw failure
        }
        activityAudioPending = false
        cleanupProblem.value = null
    }

    /** Only a missing boundary permits the scoped reader. An I/O or checkpoint failure stays fatal. */
    fun localRecordingsLocked(all: LocalRecordings, sourceRef: (String) -> String,
        pending: () -> PendingActivityAudio): LocalRecordings {
        if (!activityAudioPending) return all
        if (cleanupProblem.value != AudioCleanupProblem.UNKNOWN_RANGE) {
            try {
                finishDeletionLocked()
                return all
            } catch (_: UnknownAudioRange) { /* Keep the durable queue and its acknowledgements pending. */ }
        }
        val visible = pending().available(store, store.fragmentClips(), sourceRef)
        return LocalRecordings(visible) { settings.retentionDays }
    }

    fun requireContent() {
        barrier.require()
        settleActivityAudio()
    }

    /** Vault text and tombstones are already committed. Only their pending PCM erasure may wait. */
    fun readyForAudioSync(): Boolean {
        barrier.require()
        return try {
            settleActivityAudio()
            true
        } catch (_: UnknownAudioRange) {
            false
        }
    }

    private fun settleActivityAudio() {
        if (activityAudioPending) synchronized(lock) { finishDeletionLocked() }
    }

    /** Check session, consent and forgotten intervals again inside [write], under the audio lock. */
    fun <T> writeCapture(preloadIndex: Boolean = false, write: () -> T): T {
        barrier.require()
        if (preloadIndex) store.preloadIndex()
        return synchronized(lock, write)
    }

    fun savedRetentionDays(): Int {
        barrier.require()
        return settings.retentionDays
    }

    fun retentionSettings(queries: AudioQueries, packedModels: () -> Boolean): Pair<Int, AudioStorageUsage> {
        barrier.require()
        return synchronized(lock) {
            store.dailyJournal.retryCleanup()
            settings.retentionDays to queries.storageUsage().copy(packedModels = packedModels(),
                clearPending = store.clearPending, activityAudioPending = activityAudioPending,
                conversationDeletePending = store.conversationDeletePending,
                journalCleanupPending = store.dailyJournal.cleanupPending || store.expiryCleanupPending)
        }
    }

    fun saveRetention(days: Int, approvedDeletions: Int): Int {
        barrier.require()
        return synchronized(lock) {
            val now = System.currentTimeMillis()
            // An original whose protection was just withdrawn must be counted in the preview.
            store.retireKeptAudio(settings.retentionDays, now)
            // Only a shorter period needs to open pending journals for the deletion preview.
            val clipStarts = sequence { yieldAll(store.retentionTimes()) }
            val deletions = AudioPolicy.shorteningDeletionCount(settings.retentionDays, days, now, clipStarts)
            if (deletions > approvedDeletions) return@synchronized deletions

            settings.retentionDays = days
            check(settings.retentionDays == days)
            pruneLocked(days, now)
            // Confirm expiry against the actual files. The preference was saved even if the
            // old deletion still needs its checkpoint. Keep showing that failure separately.
            if (deletions > 0 && activityAudioPending) {
                try { finishDeletionLocked() } catch (_: Exception) { /* cleanupProblem stays visible. */ }
            }
            0
        }
    }

    /** The scheduled pass must prune even when missing boundaries still prevent explicit erasure. */
    fun pruneExpiredAudio() {
        barrier.require()
        store.preloadIndex()
        synchronized(lock) {
            // On a cold start, file-time expiry needs an inventory of standalone PCM before
            // the queued deletion can succeed. A shortening preview already takes its own.
            val days = settings.retentionDays
            pruneLocked(days, System.currentTimeMillis(), scanFirst = activityAudioPending && days > 0)
            if (activityAudioPending) finishDeletionLocked()
        }
    }

    private fun pruneLocked(days: Int, now: Long, scanFirst: Boolean = false) {
        if (scanFirst) store.sweep()
        store.prune(days, now)
        if (!scanFirst) store.sweep()
        afterPruneLocked()
    }
}

internal class AudioRuntime private constructor(val app: TacitApp) {
    val context: Context get() = app
    /** Guards recordings and voices; the worker may hold it for seconds (the one-time index migration). */
    val lock = Any()
    /** Guards only requested/generation and the recording start handshake; held for microseconds, safe on main. */
    val control = Any()
    val playback = SamplePlayback()
    val interviews = InterviewCapture()
    private val barrier = LocalAudioBarrier(lock, ::initializeLocked)
    val store = EncryptedAudioStore(context, { id ->
        playback.stopClip(id)
        playback.stopTranscript { it.continuation?.clipId == id }
    }, voiceSweepAllowed = { barrier.done }, segmentIdle = { app.vault.segmentJournal.status() == null },
        finishExplicitClear = { before, refs -> app.vault.finishExplicitAudio(before, refs) },
        readFragmentClips = { app.vault.audioFragmentClips() }, withdrawnRecordings = ::withdrawnRecordings)
    // No extra model or backup grant. Check the Vault again when a local choice is confirmed.
    fun canKeepRecord(clip: String, root: String) = synchronized(app.vault) {
        app.vault.hasPlayableAudioTranscript(clip, root) && app.vault.get(root)?.sensitivity == "normal" &&
            !app.vault.isRecordDeleted(root)
    }

    fun canEditRecording() = !clearingAudio && !pendingWrites.hasQueuedDeletion && !storage.activityAudioPending &&
        !app.vault.hasPendingRemoteAudio() && app.vault.pendingExplicitAudio() == null

    fun checkPlaybackRetention(local: LocalRecordings) {
        if (local.store !== store) return
        val days = retentionDays()
        val now = System.currentTimeMillis()
        if (store.retireKeptAudio(days, now)) store.prune(days, now)
    }

    private var checkedVaultVersion = -1L
    private var checkedRoots = emptySet<String>()
    private fun withdrawnRecordings(roots: Set<String>): Set<String> = synchronized(app.vault) {
        val vault = app.vault
        val version = vault.changes.value
        if (version == checkedVaultVersion && checkedRoots.containsAll(roots)) return@synchronized emptySet()
        val records = vault.summaryRecords(roots)
        val corrections = vault.summaryCorrections(roots)
        val withdrawn = roots.filterTo(vault.deletedRecordIds(roots).toMutableSet()) { id ->
            records[id]?.sensitivity != "normal" || corrections[id]?.sensitivity == "private"
        }
        checkedVaultVersion = version
        checkedRoots = roots - withdrawn
        withdrawn
    }
    internal val segmentDelete get() = app.library.segments
    private val recordings = LocalRecordings(store, ::retentionDays)
    val ledger = recordings.ledger
    val queries = recordings.queries
    fun namedSpeakerEvidence(): Map<String, Set<String>> =
        synchronized(lock) {
            val names = store.speakers().filterNot { it.optBoolean("ignored") || isMeSpeaker(it, null) }
                .mapNotNull { voice ->
                    voice.optString("name").takeIf(String::isNotBlank)?.let { voice.getString("id") to it }
                }.toMap()
            val evidence = mutableMapOf<String, MutableSet<String>>()
            if (names.isNotEmpty()) for (row in store.transcripts()) {
                val utterances = row.getJSONArray("utterances")
                for (i in 0 until utterances.length()) {
                    val utterance = utterances.getJSONObject(i)
                    val name = names[utterance.optString("speaker")] ?: continue
                    if (publishedUtteranceText(utterance) != null) evidence.getOrPut(name, ::mutableSetOf).add(row.getString("recordId"))
                }
            }
            evidence
        }

    private val readings by lazy { top.jinso.tacit.summary.MandarinReadings.load(context) }

    fun transcriptionVocabulary(): TranscriptionVocabulary {
        val terms = transcriptionTerms()
        return TranscriptionVocabulary(terms, if (terms.isEmpty()) null else readings)
    }

    private fun transcriptionTerms(): List<String> = try {
        val evidence = namedSpeakerEvidence()
        val local = top.jinso.tacit.summary.localSummaryKnownTerms(evidence,
            app.vault.localSummaryTermTimes(evidence.values.flatten().toSet()), System.currentTimeMillis())
        local + app.vault.summaryKnownTerms()
    } catch (_: Exception) { emptyList() }

    private val settings = object : LocalAudioSettings {
        override var retentionDays: Int
            get() = app.prefs.retentionDays
            set(value) { app.prefs.retentionDays = value }
        override var localAudioVersion: Int
            get() = app.prefs.localAudioVersion
            set(value) { app.prefs.localAudioVersion = value }
    }
    private val storage = AudioStorageAccess(lock, barrier, store, settings,
        afterPruneLocked = { reconcileManualStatusesLocked() }, erasePendingLocked = ::erasePendingAudioLocked)

    /** Only this phone's setting decides automatic expiry; a computer's value never does. */
    fun retentionDays(): Int = settings.retentionDays

    /** Full-store access, including backup and deletion, always requires a settled queue. */
    fun requireInitialized() = storage.requireContent()

    fun readyForAudioSync() = storage.readyForAudioSync()

    // The backup page only observes the deletion queues. It must not start an
    // erasure or suggest retrying a backup before the marker can be read.
    fun backupCleanup(): BackupCleanup = try {
        barrier.require()
        synchronized(lock) {
            when {
                storage.activityAudioPending || store.conversationDeletePending || app.vault.hasPendingRemoteAudio() ->
                    BackupCleanup(true)
                explicitCleanupAffectsBackup() -> BackupCleanup(true, app.vault.legacyPurgeBefore()?.let { until ->
                    // Show the actual retained interval. A retry time cannot establish its start.
                    store.clips().asSequence().filter { it.getLong("start") < until && store.hasStoredPcm(it.audioClipId()) }
                        .minOfOrNull { it.getLong("start") }?.until(until)
                }, keepForever = retentionDays() <= 0)
                else -> BackupCleanup(false)
            }
        }
    } catch (_: Exception) { BackupCleanup(true) }

    // Only check at the start of an audio snapshot. A later request invalidates
    // the Vault snapshot, and a sample change invalidates PhoneRecordings. If
    // the originals expired locally, a disconnected phone can still back up.
    internal fun explicitCleanupAffectsBackup() = synchronized(lock) {
        val vault = app.vault
        val held = vault.pendingExplicitAudio() ?: return@synchronized false
        val clips = store.clips()
        val before = held.before
        if (before != null && clips.any { it.getLong("start") < before && store.hasStoredPcm(it.audioClipId()) })
            return@synchronized true
        val refs = vault.currentAudioCleanupRefs(held.refs)
        if (refs.isEmpty()) return@synchronized false
        try {
            store.hasUnattributedPcm() || store.hasRemoteSpeech(refs, vault::audioSourceRef)
        } catch (_: Exception) {
            // Corrupt or conflicting continuations cannot establish that a clip is safe to export.
            true
        }
    }
    private fun localRecordingsLocked(): LocalRecordings =
        storage.localRecordingsLocked(recordings, { app.vault.audioSourceRef(it) }) {
            check(app.vault.segmentJournal.status() == null)
            checkNotNull(pendingAudio)
        }

    fun <T> readRecordings(block: (LocalRecordings) -> T): CompletableFuture<T> =
        CompletableFuture.supplyAsync({
            barrier.require()
            synchronized(lock) { block(localRecordingsLocked()) }
        }, reader)

    /** Return the slow part of the read (file probes or starting playback) to run outside the lock. */
    fun <T> readRecordingsThen(snapshot: (LocalRecordings) -> () -> T): CompletableFuture<T> =
        CompletableFuture.supplyAsync({
            barrier.require()
            store.preloadIndex()
            val finish = synchronized(lock) { snapshot(localRecordingsLocked()) }
            finish()
        }, reader)

    fun <T> changeRecordings(block: (LocalRecordings) -> T): CompletableFuture<T> = submit {
        try {
            barrier.require()
            synchronized(lock) { block(localRecordingsLocked()) }
        } finally { changed() }
    }

    fun savedRetentionDays() = CompletableFuture.supplyAsync(storage::savedRetentionDays, reader)

    fun retentionSettings() = CompletableFuture.supplyAsync({
        storage.retentionSettings(queries) {
            models.current()?.let(PackedSpeechModels::packed) == true || LocalTranscription.packed(app)
        }
    }, reader)

    fun retryClear() = submit {
        try {
            barrier.require()
            val resume = synchronized(lock) {
                val incomplete = store.conversationDeletePending
                store.retryClear()
                incomplete
            }
            if (resume) recovery.afterCleanup(::schedule)
        } finally { changed() }
    }

    fun saveLocalRetention(days: Int, approvedDeletions: Int) = submit {
        try { storage.saveRetention(days, approvedDeletions) } finally { changed() }
    }

    private fun initializeLocked() {
        // Read the old cache before the store loads, so nothing can be judged without the old "me".
        val vault = app.vault
        val upgraded = initializeLocalAudio(store, settings, vault::syncConnection, vault::retireLegacyAudioPolicy,
            vault::retirePendingAudioSeed, ::seedAdopted)
        pendingAudio = vault.pendingActivityAudio().takeIf { it.isNotEmpty() }?.let(::PendingActivityAudio)
        storage.activityAudioPending = pendingAudio != null
        store.saveGaps.load()
        val restored = store.recoverDailyAudio(retentionDays(), System.currentTimeMillis(), ::initialAudioStage)
        if (!restored) report(R.string.recording_tail_failed)
        if (upgraded) invalidatePolicy()
        if (upgraded || store.saveGaps.pending.isNotEmpty()) changed()
        scheduleFileReconcile(retryDaily = !restored || store.dailyJournal.cleanupPending)
    }

    private val maintenance = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "tacit-audio-files").apply { priority = Thread.MIN_PRIORITY; isDaemon = true }
    }
    private val dailyWrites = DailyAudioWrites(maintenance)

    /**
     * Once per process, well after startup: forget clips whose PCM is gone and inventory unindexed PCM.
     * The first screen never waits for this directory scan.
     */
    private fun scheduleFileReconcile(retryDaily: Boolean) {
        maintenance.schedule({
            runCatching {
                store.preloadIndex()
                val noticesChanged = synchronized(lock) {
                    val previous = store.saveGaps.pending
                    if (retryDaily) {
                        val restored = store.recoverDailyAudio(retentionDays(), System.currentTimeMillis(), ::initialAudioStage)
                        if (restored && message == R.string.recording_tail_failed) message = null
                    }
                    store.reconcileFiles()
                    previous != store.saveGaps.pending
                }
                if (noticesChanged || retryDaily) changed()
                if (retryDaily) schedule()
            }.onFailure { android.util.Log.w("TacitAudio", "Audio file reconcile failed: ${it.javaClass.simpleName}") }
            // Never run multi-GB model maintenance on the recording or daily write queue.
            modelWorker.execute {
                // A crash during downgrade leaves legacy mode enabled, so the charging worker
                // will not run model compression. Reclaim only unpublished model stages here.
                runCatching { models.current()?.let(PackedSpeechModels::clearPartial) }
                    .onFailure { android.util.Log.w("TacitAudio", "Model cleanup deferred: ${it.javaClass.simpleName}") }
                runCatching { LocalTranscription.compactInstalled(app) { packing.legacy } }
                    .onFailure { android.util.Log.w("TacitAudio", "Model maintenance failed: ${it.javaClass.simpleName}") }
            }
        }, FILE_RECONCILE_DELAY_SECONDS, java.util.concurrent.TimeUnit.SECONDS)
    }

    fun pruneExpiredAudio(): CompletableFuture<Unit> = submit {
        try { storage.pruneExpiredAudio() } finally { changed() }
    }

    /** Called under [lock]; the capture buffer may still join the last conversation. */
    fun cleanupProtection(forPacking: Boolean = false) = AudioCleanupProtection(
        activeSince = if (recording || requested) {
            System.currentTimeMillis() - AudioPolicy.CONVERSATION_GAP_MS - AUDIO_CLIP_SECONDS * 1000L
        } else null,
        playingClip = playback.playingClip(includeTranscript = false),
        playingTail = playback.playingTail(),
        busyConversations = protectedConversations(manualTranscriptions.value, pendingDeletes, forPacking),
    )
    /** This phone's stored print for "me", or null. Caller holds [lock]. */
    fun voiceprint(): Voiceprint? = store.localVoiceprint()

    /** Pairing can persist a receipt after this process has already passed the startup barrier. */
    fun consumePendingSeed() = synchronized(lock) {
        requireInitialized()
        val vault = app.vault
        store.consumePendingVoiceprint(vault.syncConnection(), vault::retirePendingAudioSeed, ::seedAdopted)
    }

    private fun seedAdopted() {
        invalidatePolicy()
        changed()
        schedule()
    }

    // A long read of the audio store must not move the phone's cutoff. Serialize
    // only the receipt and the final offset checks, never the PCM writes or network.
    private val receiptLock = Any()

    private fun captureOffset(start: Long, count: Int) =
        synchronized(receiptLock) { pendingWrites.samplesToSkip(start, count) }

    /** A mailbox DELETE or a pending cut can delay disk cleanup. Split live blocks
     * at first receipt so a retry cannot delete a whole, newly sealed block. */
    fun receiveExplicitCleanup(hub: String, requested: Long?, refs: Set<String>, poll: AudioPoll,
        now: () -> Long = System::currentTimeMillis): AudioPurge? {
        if (requested == null) return app.vault.receiveExplicitAudio(hub, null, refs, poll = poll)
        return synchronized(receiptLock) {
            val received = now()
            app.vault.receiveExplicitAudio(hub, requested, refs, received, poll)?.also(pendingWrites::forgetBefore)
        }
    }

    /**
     * A computer's explicit cleanup: recordings before the [purge] cutoff and the conversations in [refs]. Nothing else: no
     * retention, no stopping unrelated playback. An empty request touches nothing, not even running playback.
     */
    fun applyExplicitCleanup(purge: AudioPurge?, refs: Set<String>) {
        if (purge == null && refs.isEmpty()) return
        val beforeMillis = purge?.before
        requireInitialized()
        val uncertain = synchronized(lock) {
            val currentRefs = app.vault.currentAudioCleanupRefs(refs)
            if (purge == null && currentRefs.isEmpty()) {
                app.vault.finishExplicitAudio(null, refs)
                return
            }
            invalidatePolicy()
            fun removes(id: String): Boolean {
                val clip = store.clip(id) ?: return true
                return (beforeMillis != null && clip.getLong("start") < beforeMillis) ||
                    clip.optString("conversation") in currentRefs || app.vault.audioSourceRef(id) in currentRefs
            }
            store.applyExplicitCleanup(beforeMillis, currentRefs, beforeErase = {
                playback.stopTranscript { target -> target.usesClip(::removes) }
                playback.stopSampleUsing(::removes)
                if (purge != null) pendingWrites.forgetBefore(purge)
            }, wireRef = app.vault::audioSourceRef)
            val retained = purge != null && beforeMillis == null &&
                (pendingWrites.hasCaptureBefore(purge.verifyBefore) || store.hasAudioBefore(purge.verifyBefore))
            app.vault.finishExplicitAudio(if (retained) null else purge?.verifyBefore, refs)
            reconcileManualStatusesLocked()
            retained
        }
        changed()
        schedule()
        if (uncertain) throw UnknownAudioRange("The first cleanup receipt time is unknown")
    }

    /** Hold the audio lock until History tombstones are saved so backfill cannot recreate the records. */
    fun applyRecordDeletions(deletes: List<AudioRecordDeletion>, persist: () -> Unit) = synchronized(lock) {
        requireInitialized()
        invalidatePolicy()
        for (deletion in deletes) {
            playback.stopTranscript { target ->
                target.recordId == deletion.id || target.usesClip { app.vault.audioSourceRef(it) == deletion.sourceRef }
            }
            playback.stopSampleUsing { app.vault.audioSourceRef(it) == deletion.sourceRef }
            store.deleteRecord(deletion, app.vault::audioSourceRef)
        }
        persist()
        changed()
    }

    private var pendingAudio: PendingActivityAudio? = null
    val cleanupProblem get() = storage.cleanupProblem

    /** Caller holds [lock]. The encrypted queue was committed with the record tombstones. */
    fun markActivityAudioPendingLocked() {
        storage.activityAudioPending = true
        invalidatePolicy()
    }

    fun finishActivityAudioDeletionLocked() = storage.finishDeletionLocked()

    private fun erasePendingAudioLocked() {
        val vault = app.vault
        val pending = pendingAudio ?: PendingActivityAudio(vault.pendingActivityAudio()).also { pendingAudio = it }
        val ids = pending.records
        val refs = pending.refs
        val clips = store.transcripts().filter { it.getString("recordId") in ids }
            .mapTo(HashSet()) { it.getString("clipId") }
        fun matches(clip: String) = clip in clips || vault.audioSourceRef(clip) in refs
        playback.stopTranscript { it.recordId in ids || it.usesClip(::matches) }
        playback.stopSampleUsing(::matches)
        // Throws while the deletion cannot finish (the index log not emptied): the pending deletion stays queued.
        store.deleteRecords(ids, ::matches)
        vault.finishActivityAudioDeletion(ids)
        pendingAudio = null
        changed()
    }

    fun deleteHistoryAudio(review: ReviewedRecordDeletion, withdraw: (Set<String>) -> Unit) =
        change<RecordDeletionResult?> {
            require(review.source == Sources.AUDIO)
            synchronized(lock) {
                val removed = app.vault.deleteAndNotify(review, withdraw) ?: return@change null
                markActivityAudioPendingLocked()
                try {
                    finishActivityAudioDeletionLocked()
                } catch (_: Exception) {
                    // The text is already gone. Report incomplete erasure and leave the queue for recovery.
                    return@change RecordDeletionResult(removed, cleanupProblem.value ?: AudioCleanupProblem.RETRY)
                }
                runCatching { store.dropUnusedSpeakers() }
                RecordDeletionResult(removed)
            }
        }

    fun deleteConversationAudio(conversationId: String, clipIds: Set<String>) = pendingWrites.queueDeletion {
        require(clipIds.isNotEmpty())
        check(pendingDeletes.add(conversationId)) { "Audio deletion already pending" }
        runAudioDeletion(onFinished = { pendingDeletes.remove(conversationId) }) {
            invalidatePolicy()
            change {
                synchronized(lock) {
                    if (store.conversationDeletePending) return@synchronized DeleteConversationAudioResult.PREVIOUS_PENDING
                    playback.stop()
                    val result = try {
                        store.deleteConversationAudio(conversationId, clipIds)
                    } catch (failure: Exception) {
                        if (!runCatching { store.conversationDeletePending }.getOrDefault(false)) throw failure
                        return@synchronized DeleteConversationAudioResult.CLEANUP_PENDING
                    }
                    if (result != DeleteConversationAudioResult.CHANGED && result != DeleteConversationAudioResult.PREVIOUS_PENDING)
                        manualTranscriptions.update { it - conversationId }
                    result
                }
            }
        }
    }

    fun deleteSince(from: Long): CompletableFuture<Unit> = pendingWrites.queueDeletion { until ->
        invalidatePolicy()
        change {
            var complete = false
            val withdrawn = synchronized(lock) {
                app.vault.deleteRecordings(from, until) { ids, matchRef ->
                    complete = store.deleteBetween(from, until, ids, matchRef) {
                        // Fence late writes only after Vault and index checks pass, using the
                        // original confirmation time even if the worker had to wait.
                        playback.stop()
                        pendingWrites.forget(from, until)
                    }
                    reconcileManualStatusesLocked()
                }
            }
            // A damaged, unindexed stop-time file must not strand the other transcripts.
            app.sync.withdrawTimelineRecords(withdrawn)
            if (!complete) throw CorruptAudioFile()
        }
    }

    fun confirmConversation(conversationId: String, clipIds: Set<String>): CompletableFuture<Unit> {
        invalidatePolicy()
        return changeRecordings { local ->
            store.prune(retentionDays())
            // Do not remember new consent in a disabled source. Starting the microphone later
            // must not silently transcribe a request the phone could not accept.
            if (!allowed()) throw AudioRetryRejected(R.string.untranscribed_disabled)
            local.ledger.confirmConversation(conversationId, clipIds)
            reconcileManualStatusesLocked(source = local.ledger)
            schedule()
        }
    }

    /** Rebuild waiting and failed statuses from retained clips, including after a process restart. */
    fun reconcileManualStatusesLocked(preserveRunning: Boolean = false, source: AudioLedger = ledger) {
        val statuses = source.pendingTranscriptionStatuses()
        val ready = models.current() != null
        manualTranscriptions.update { current ->
            statuses.filterValues { ready || it == ManualTranscriptionStatus.FAILED }.mapValues { (id, status) ->
                if (preserveRunning && current[id] == ManualTranscriptionStatus.RUNNING) ManualTranscriptionStatus.RUNNING
                else status
            }
        }
    }

    fun retryConversation(conversationId: String): CompletableFuture<Unit> {
        invalidatePolicy()
        return changeRecordings { local ->
            try {
                store.prune(retentionDays())
                local.ledger.retryConfirmedClips(conversationId, recordingEnabled = allowed(),
                    modelsReady = models.current() != null, mac = voiceprint())
            } catch (rejected: AudioRetryRejected) {
                retryTranscriptionRejected.tryEmit(rejected.messageId)
                throw rejected
            }
            reconcileManualStatusesLocked(source = local.ledger)
            schedule()
        }
    }

    fun restoreIgnoredCandidates(): CompletableFuture<Int> {
        invalidatePolicy()
        return change { synchronized(lock) { ledger.restoreIgnoredCandidates() } }
    }

    val models = SpeechModels(context)
    val qnnModels = QnnModels(context)
    @Volatile var accelerationFallback = false; private set
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "tacit-local-audio") }
    // Page reads only take [lock] briefly; they must not queue behind a long transcription drain on [worker].
    private val reader = Executors.newSingleThreadExecutor { r -> Thread(r, "tacit-audio-read") }
    private val modelWorker = Executors.newSingleThreadExecutor { r -> Thread(r, "tacit-model-download") }
    val preparation = SpeechModelPreparation(modelWorker)
    val modelPreparation get() = preparation.state

    private val preciseFiles by lazy { PreciseModelFiles(LocalTranscription.directory(app)) }

    fun preciseModelPreview() = if (modelPreparation.value.busy) null
        else preciseFiles.preview(app.vault.transcriptionSettings())

    // Share the download/compaction executor, not the capture queue. Recheck the local quality
    // under the same lock used for settings changes, even if the dialog has been open a while.
    fun releasePreciseModel(preview: PreciseModelPreview): CompletableFuture<ReclaimedSpace> {
        check(!modelPreparation.value.busy)
        return CompletableFuture.supplyAsync({
            check(!modelPreparation.value.busy)
            PreciseSession.whileIdle {
                val vault = app.vault
                synchronized(vault) { preciseFiles.release(preview, vault.transcriptionSettings()) }
            }
        }, modelWorker)
    }

    fun preparePrecise(roots: Set<String>?, allowDownload: Boolean) = preparation.preparePrecise(
        roots,
        prepare = { token, progress ->
            if (!LocalTranscription.hasMemory(app)) throw SpeechModelProblem(R.string.asr_memory)
            LocalTranscription.prepare(app, token, progress, oneOff = roots != null, allowDownload = allowDownload) { packing.legacy }
        },
        select = {
            PreciseSession.open(app).use { }
            // A lengthy download must not overwrite provider settings copied in the meantime.
            val vault = app.vault
            synchronized(vault) {
                val current = vault.transcriptionSettings()
                check(!current.cloud)
                vault.saveTranscriptionSettings(current.copy(quality = "precise"))
            }
        },
        refine = { selected, model -> relistenWorker.refine(selected, model).get() },
    )

    // Use the recording worker so a download never races an ASR write or resurrects a removed clip.
    private fun trackModelWait(started: Boolean) {
        val at = System.currentTimeMillis()
        submit {
            requireInitialized()
            val next = when {
                models.current() != null -> AudioStage.QUEUE
                started -> AudioStage.MODEL_PREPARATION
                else -> AudioStage.NO_MODEL
            }
            val clips = synchronized(lock) { store.clips() }
            for (clip in clips) synchronized(lock) {
                val stage = clip.audioStage()
                if (stage == AudioStage.NO_MODEL || stage == AudioStage.MODEL_PREPARATION) {
                    if (clip.moveAudioStage(next, at) && store.exists(clip.audioClipId())) store.saveClip(clip)
                }
            }
        }
    }
    fun downloadModels(): CompletableFuture<Unit> {
        val cancellation = preparation.begin(SpeechPreparationPhase.DOWNLOADING)
        trackModelWait(started = true)
        return CompletableFuture.supplyAsync({
            val stage = models.download(cancellation) { bytes, _ ->
                val label = if (bytes == 0L) R.string.model_connecting_download else R.string.model_downloading
                preparation.update(SpeechPreparationPhase.DOWNLOADING, bytes, UiMessage(label))
            }
            try {
                cancellation.check()
                preparation.update(SpeechPreparationPhase.VALIDATING, SpeechModelCatalog.totalBytes, UiMessage(R.string.model_wait_recording))
                // Only native load and pointer switch share the audio worker; network IO never blocks it.
                prepareModel {
                    cancellation.check()
                    preparation.update(SpeechPreparationPhase.VALIDATING, SpeechModelCatalog.totalBytes, UiMessage(R.string.model_verified_loading))
                    replaceSpeechEngine(::closeEngine, ::schedule) { models.activate(stage, cancellation) }
                }.get()
            } catch (error: Throwable) {
                if (models.current() != stage) stage.deleteRecursively()
                throw error
            }
            Unit
        }, modelWorker).whenComplete { _, error ->
            preparation.finish(error)
            trackModelWait(started = false)
            if (error == null) runCatching { AudioMaintenanceWorker.scheduleTagging(app) }
        }
    }
    fun downloadAcceleration(): CompletableFuture<Unit> {
        check(QnnCatalog.supported()) { "当前设备不支持本机加速" }
        val cancellation = preparation.begin(SpeechPreparationPhase.DOWNLOADING, SpeechModelTarget.Acceleration)
        return CompletableFuture.supplyAsync({
            check(models.current() != null) { "请先准备语音模型" }
            val stage = qnnModels.download(cancellation) { bytes, _ ->
                preparation.update(SpeechPreparationPhase.DOWNLOADING, bytes, UiMessage(if (bytes == 0L) R.string.model_connecting_download else R.string.acceleration_downloading))
            }
            try {
                preparation.update(SpeechPreparationPhase.VALIDATING, QnnCatalog.archive.bytes, UiMessage(R.string.model_wait_recording))
                prepareModel {
                    cancellation.check()
                    preparation.update(SpeechPreparationPhase.VALIDATING, QnnCatalog.archive.bytes, UiMessage(R.string.acceleration_validating))
                    replaceSpeechEngine(::closeEngine, ::schedule) { qnnModels.activate(stage, cancellation) }
                }.get()
            } catch (error: Throwable) {
                if (qnnModels.current() != stage) stage.deleteRecursively()
                throw error
            }
            Unit
        }, modelWorker).whenComplete { _, error -> preparation.finish(error) }
    }
    fun importModels(install: () -> java.io.File): CompletableFuture<Unit> {
        preparation.begin(SpeechPreparationPhase.IMPORTING)
        trackModelWait(started = true)
        return prepareModel {
            preparation.update(SpeechPreparationPhase.IMPORTING, 0, UiMessage(R.string.model_importing))
            replaceSpeechEngine(::closeEngine, ::schedule, install)
        }.whenComplete { _, error ->
            preparation.finish(error)
            trackModelWait(started = false)
            if (error == null) runCatching { AudioMaintenanceWorker.scheduleTagging(app) }
        }
    }

    // Model operations have their own result in Speech Settings. Leave the recording message alone.
    private fun prepareModel(block: () -> Unit): CompletableFuture<Unit> = CompletableFuture.supplyAsync({
        block()
        reportProcessingProblem(generation, R.string.audio_processing_failed, failed = false)
        changed()
    }, worker)

    private val drains = AudioDrainQueue()
    @Volatile private var firstPassActive = false
    val relistenWorker by lazy { PhoneRelistenWorker(this) }
    // Monitoring usually stays on all day, so relisten runs beside capture (measured: no missed blocks) and
    // only yields to the first pass; the worker checks this before every line and closes its model when busy.
    val recordingProcessorBusy get() = firstPassActive || drains.busy
    fun relistenBusy() = recordingProcessorBusy || !allowed() ||
        cleanupProblem.value == AudioCleanupProblem.UNKNOWN_RANGE
    fun requestRelisten() {
        if (PHONE_RELISTEN_ENABLED && !relistenBusy()) relistenWorker.request()
    }
    private val pendingDeletes = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val pendingWrites = PendingAudioWrites()

    /** Start probing when work depends on the outcome. Never sleep on the capture or
     * processing thread. The first successful reload decides the old generation once. */
    fun waitForClearOutcome() = pendingWrites.waitForClear {
        fun probe(seconds: Long) {
            try {
                synchronized(lock) { store.resolveClearOutcome() }
            } catch (_: Exception) {
                maintenance.schedule({ worker.execute { probe(minOf(30L, seconds * 2)) } },
                    seconds, java.util.concurrent.TimeUnit.SECONDS)
                return
            }
            pendingWrites.clearResolved()
            changed()
        }
        probe(1L)
    }
    val packing by lazy {
        AudioPacking(store, lock, ::requireInitialized, ::changed,
            { pendingWrites.hasPendingWrites || dailyWrites.hasPendingWrites },
            {
                models.current()?.let(PackedSpeechModels::restore)
                LocalTranscription.restoreInstalled(app)
            }, { cleanupProtection(forPacking = true) })
    }
    private data class StoragePause(val generation: Long, val discardEpoch: Long, val start: Long)
    @Volatile private var storagePause: StoragePause? = null
    val storagePaused get() = storagePause != null
    val storageReady get() = pendingWrites.hasCapacity

    fun reserveCapture(token: Long, start: Long): PendingAudioWrites.Reservation {
        pendingWrites.reserve(start)?.let { return it }
        synchronized(control) {
            val owner = session
            if (requested && owner.generation == token && allowed() && storagePause == null) {
                storagePause = StoragePause(token, owner.discardEpoch, start)
            }
        }
        changed()
        throw RecordingStorageFull()
    }

    fun finishStoragePause(token: Long, end: Long = System.currentTimeMillis()): Boolean {
        val pause = synchronized(control) {
            val pause = storagePause?.takeIf { it.generation == token } ?: return false
            storagePause = null
            pause
        }
        if (pause.start < end && pause.discardEpoch == session.discardEpoch) {
            // A long transcription can still own the PCM worker after capacity
            // returns. Only an undecided clear needs to wait behind that worker.
            fun savePause() = storage.writeCapture {
                if (store.clearOutcomeUnknown) return@writeCapture false
                if (pause.discardEpoch == session.discardEpoch && allowed() && !isForgotten(pause.start, end) &&
                    store.acceptsCapture(pause.generation)) {
                    store.saveGaps.failed(pause.start, end)
                }
                true
            }
            maintenance.execute {
                if (savePause()) changed()
                else pendingWrites.afterSaves(worker) { savePause(); changed() }
            }
        }
        changed()
        return true
    }
    /** Whether audio from this period was deleted by the user while it was still being captured or saved. */
    fun isForgotten(start: Long, end: Long) = pendingWrites.isForgotten(start, end)
    @Volatile var stopMicrophone: (() -> Unit)? = null
    // A replacement service must still check for the caller that was using the microphone.
    val microphoneYielded = java.util.concurrent.atomic.AtomicBoolean()
    fun startingMessage() = if (microphoneYielded.get()) R.string.recording_waiting_for_microphone
        else R.string.recording_notification_starting
    @Volatile var requested = false
    val changes = MutableStateFlow(0L)
    val manualTranscriptions = MutableStateFlow<Map<String, ManualTranscriptionStatus>>(emptyMap())
    val transcribing = MutableStateFlow<String?>(null)
    val retryTranscriptionRejected = MutableSharedFlow<Int>(extraBufferCapacity = 1)
    fun changed() = changes.update { it + 1 }
    @Volatile var activeCaptureRun: String? = null
    @Volatile var clearingAudio = false
    @Volatile private var recordingOwner: Long? = null
    val recording get() = recordingOwner != null

    fun microphoneStarted(token: Long) = synchronized(control) {
        check(requested && token == generation)
        recordingOwner = token
        changed()
    }

    /** An old waiter may exit after a replacement has already opened the microphone.
     * A discard, on the other hand, advances the generation before the input stops. */
    fun microphoneStopped(token: Long) = synchronized(control) {
        interviews.interrupt(token)
        if (generation != token && recordingOwner != token) return@synchronized
        if (token == generation) requested = false
        recordingOwner = null
        silenced = false
        playingOut = false
        processingProblem = null
        changed()
    }
    @Volatile var silenced = false
    @Volatile var playingOut = false
    @Volatile private var session = CaptureSession()
    val generation get() = session.generation
    /** Writers hold control. Capture and disk workers each read one immutable snapshot. */
    fun newSession(discard: Boolean = false) {
        interviews.interrupt(generation)
        session = session.next(discard)
    }
    fun beginCall(run: String): CaptureSession {
        interviews.interrupt(generation)
        session = session.separateCall()
        activeCaptureRun = run
        return session
    }
    fun mayFinishCall(owner: CaptureSession) = owner.discardEpoch == session.discardEpoch
    private val policyRevisions = java.util.concurrent.atomic.AtomicLong()
    private val policyRevision get() = policyRevisions.get()
    @Volatile var message: Int? = null
    @Volatile var processingProblem: Int? = null
    private val cloudTranscription = CloudTranscriptionClient()
    private var engine: AcceleratedSpeechEngine? = null
    fun allowed() = app.prefs.enabled(AUDIO_SOURCE)
    fun invalidatePolicy() { policyRevisions.incrementAndGet() }
    fun report(text: Int) { message = text; changed() }
    fun <T> submit(block: () -> T): CompletableFuture<T> = CompletableFuture.supplyAsync(block, worker)
    /** Read-only queries that hold [lock] themselves; they run beside the processing [worker]. */
    fun <T> read(block: () -> T): CompletableFuture<T> =
        CompletableFuture.supplyAsync({ requireInitialized(); block() }, reader)
    /** For work that changes recordings or voices: signals pages even when the work fails halfway. */
    fun <T> change(block: () -> T): CompletableFuture<T> = submit { try { requireInitialized(); block() } finally { changed() } }
    fun closeEngine() { engine?.close(); engine = null; accelerationFallback = false }

    private fun initialAudioStage() = when {
        models.current() != null -> AudioStage.QUEUE
        modelPreparation.value.preparingBase -> AudioStage.MODEL_PREPARATION
        else -> AudioStage.NO_MODEL
    }

    /** Only daily microphone audio goes through this gate. Calls have separate consent and input checks. */
    fun dailyBuffer(token: Long, interview: Interview? = null,
        takeReservation: () -> PendingAudioWrites.Reservation): DailyAudioBuffer {
        require(interview == null || interview.generation == token)
        var draft: DailyAudioWrites.Draft? = null
        fun takeDraft() = draft.also { draft = null }
        return DailyAudioBuffer(
            begin = { synchronized(control) { activeCaptureRun = it } },
            save = { pcm, start, run, frame, tail ->
                captured(pcm, start, token, run, takeReservation(), final = tail, firstFrame = frame,
                    draft = takeDraft(), interview = interview)
            },
            finished = { run -> captureFinished(run, interview != null) },
            cancel = { discardDraft(takeDraft()) },
            protect = { pcm, size, start, run, frame ->
                val captured = session
                if (captured.generation == token) {
                    val current = draft ?: dailyWrites.Draft(DailyBlock(start, run, frame,
                        interview?.id ?: captured.dailyId, null, keepInterview = interview?.keep == true))
                        .also { draft = it }
                    current.protect(pcm, size) { offset, part ->
                        protectDaily(current, captured, offset, part)
                    }
                }
            },
        )
    }

    private fun protectDaily(draft: DailyAudioWrites.Draft, captured: CaptureSession, offset: Int, part: ShortArray) {
        storage.writeCapture {
            val block = draft.block
            if (draft.closed || captured.discardEpoch != session.discardEpoch || !allowed() ||
                !store.acceptsCapture(captured.generation)) return@writeCapture
            val skip = captureOffset(block.start, offset + part.size)
            if (skip == offset + part.size) return@writeCapture
            val header = if (offset <= skip) {
                check(store.canStageDailyAudio())
                draft.header(pendingAudio?.stamp).copy(scope = app.vault.operationDestination()?.let(::operationScope))
            } else block
            store.dailyJournal.appendRetained(header, offset, part, skip)
        }
    }

    private fun discardDraft(draft: DailyAudioWrites.Draft?) {
        if (draft == null) return
        draft.closed = true
        maintenance.execute {
            synchronized(lock) { store.dailyJournal.discard(draft.block.id) }
            changed()
        }
    }

    /**
     * Called on the capture thread. Encryption and disk writes happen on the worker so a slow write
     * can never stall AudioRecord and drop audio; the caller may reuse [pcm] as soon as this returns.
     */
    fun captured(pcm: ShortArray, start: Long, token: Long, captureRun: String,
        reservation: PendingAudioWrites.Reservation, final: Boolean = false,
        firstFrame: Long? = null, call: CallRun? = null, draft: DailyAudioWrites.Draft? = null,
        callOwner: CaptureSession? = null, interview: Interview? = null) {
        // A full block and a short tail both belong to the call that read them.
        val retiringCall = callOwner?.takeIf { call?.id == captureRun }
        val captured = retiringCall ?: session
        fun discard() {
            reservation.close()
            discardDraft(draft)
        }
        if (token != captured.generation || !allowed()) return discard()
        // A full block can have passed the final input check just before Stop.
        // Only that retiring input may seal it. Never accept an unrelated or stale run.
        if (!requested && !final && retiringCall == null && activeCaptureRun != captureRun) return discard()
        val count = pcm.size
        val end = start + (count * 1000L / SAMPLE_RATE).coerceAtLeast(1)
        fun keep() = captured.discardEpoch == session.discardEpoch && allowed() &&
            pendingWrites.samplesToSkip(start, count) < count
        if (!keep()) return discard()
        val captureElapsed = SystemClock.elapsedRealtime().takeUnless { final }
        pendingWrites.enqueuePcm(worker, captureRun, start, pcm, captured, { session }, ::schedule, reservation) { copy ->
            var saved = false
            try {
                if (!keep()) return@enqueuePcm
                val destination = runCatching { app.vault.operationDestination() }.getOrNull()
                val scope = destination?.let(::operationScope)
                // Normal stop + restart cannot revoke the previous session's unfinished writes.
                var duration = 0L
                val clip = storage.writeCapture(preloadIndex = true) {
                    if (!keep() || !store.acceptsCapture(token)) return@writeCapture null
                    val skip = captureOffset(start, copy.size)
                    if (skip == copy.size) return@writeCapture null
                    val samples = if (skip == 0) copy else copy.copyOfRange(skip, copy.size)
                    try {
                        duration = samples.size * 1000L / SAMPLE_RATE
                        store.add(samples, start + skip * 1000L / SAMPLE_RATE, scope, captureRun, captureElapsed,
                            id = draft?.block?.id ?: java.util.UUID.randomUUID().toString(),
                            firstFrame = firstFrame?.plus(skip), call = call,
                            dailySession = draft?.block?.session ?: interview?.id ?: captured.dailyId,
                            keepInterview = call == null && interview?.generation == token && interview.keep,
                            initialStage = initialAudioStage(),
                            captureStamp = if (draft != null) draft.header(pendingAudio?.stamp).captureStamp else pendingAudio?.stamp).also {
                            saved = true
                            if (draft != null) {
                                draft.closed = true
                                store.dailyJournal.retire(it)
                            }
                        }
                    } finally { if (samples !== copy) samples.fill(0) }
                }
                if (clip == null) return@enqueuePcm
                synchronized(lock) { store.saveGaps.flush() }
                reportProcessingProblem(token, R.string.recording_save_failed, failed = false)
                if (destination != null && scope != null) {
                    app.vault.withOperationJournal(destination) {
                        audioCaptured(clip, duration, scope, System.currentTimeMillis())
                    }
                }
            } catch (error: Throwable) {
                // A failure in diagnostics after a successful save is not missing audio. A failed
                // stop-time write, on the other hand, must remain visible even after a restart.
                if (!saved && keep()) {
                    synchronized(lock) {
                        if (keep()) {
                            val skip = captureOffset(start, count)
                            if (skip < count) {
                                val retained = start + skip * 1000L / SAMPLE_RATE
                                store.saveGaps.failed(retained, maxOf(retained + 1, end))
                            }
                        }
                    }
                    reportProcessingProblem(token, R.string.recording_save_failed, failed = true)
                }
                throw error
            } finally {
                if (!saved && draft != null) {
                    if (!keep()) discardDraft(draft)
                    else maintenance.execute {
                        // An index failure may precede add(), or pending checkpoints may
                        // still be queued. Retire the writer only after those checkpoints.
                        synchronized(lock) { store.dailyJournal.finishWriting(draft.block.id) }
                        changed()
                    }
                }
                changed()
            }
        }
    }

    fun callOutcome(run: CallRun, levels: CallLevels) {
        pendingWrites.afterSaves(worker) {
            synchronized(lock) { store.saveCallOutcome(run, levels) }
            changed()
        }
    }

    fun captureFinished(run: String, interview: Boolean = false) {
        // Queue behind the final write so the previous clip can see that tail before flushing.
        submit {
            synchronized(control) { if (activeCaptureRun == run) activeCaptureRun = null }
            if (interview) changed()
            schedule()
        }
    }

    private val tailHandler = Handler(context.mainLooper)
    private val retryTail = Runnable { schedule() }
    private val retryDrain = Runnable { if (allowed()) schedule() }
    private val recovery = AudioDrainRecovery { delay -> tailHandler.postDelayed(retryDrain, delay) }

    private fun waitForNext(clip: JSONObject): Long? =
        pendingWrites.deadline(clip, activeCaptureRun, session.discardEpoch, SystemClock.elapsedRealtime())

    private fun reportProcessingProblem(token: Long, problem: Int, failed: Boolean) {
        synchronized(control) {
            if (generation != token || !requested) return
            val next = recordingProblemAfter(processingProblem, problem, failed)
            if (next == processingProblem) return
            processingProblem = next
        }
        changed()
    }

    fun schedule() {
        if (!drains.request(generation)) return
        submit {
            val policyAtStart = policyRevision
            val token = generation
            var outcome: AudioDrainOutcome? = null
            drains.runScheduled(token, pendingWrites, ::schedule, process = {
                tailHandler.removeCallbacks(retryDrain)
                recovery.started()
                try {
                    outcome = drain()
                    recovery.succeeded()
                } catch (error: Throwable) {
                    reportProcessingProblem(token, R.string.audio_processing_failed, failed = true)
                    if (error is Exception && token == generation && policyAtStart == policyRevision &&
                        allowed() && models.current() != null) recovery.failed(error)
                    throw error
                }
            }) { restarted ->
                if (restarted && requested && allowed() && models.current() != null) schedule()
                // A new segment or voiceprint can arrive while processing the current snapshot.
                outcome?.let { completed ->
                    tailHandler.removeCallbacks(retryTail)
                    val deferred = completed.deferred
                    if (allowed() && models.current() != null && synchronized(lock) {
                            completed.retry || policyAtStart != policyRevision || localRecordingsLocked().store.clips().any {
                                microphoneClip(it) && !it.getBoolean("analyzed") && store.exists(it.audioClipId()) &&
                                    it.canAttemptAudio() &&
                                    (it.audioClipId() != deferred?.clipId || waitForNext(it) == null)
                            }
                        }) schedule()
                    else deferred?.let {
                        tailHandler.postDelayed(retryTail, maxOf(0, it.deadline - SystemClock.elapsedRealtime()))
                    }
                }
                requestRelisten()
            }
        }
    }
    data class AudioDrainOutcome(val deferred: DeferredAudioAnalysis? = null, val retry: Boolean = false)

    private fun drain(): AudioDrainOutcome {
        if (!PHONE_RELISTEN_ENABLED) return drainFirstPass()
        firstPassActive = true
        return try { drainFirstPass() } finally {
            firstPassActive = false
            requestRelisten()
        }
    }

    private fun drainFirstPass(): AudioDrainOutcome {
        val token = generation
        barrier.require()
        store.preloadIndex()
        val (available, policy, voiceprint) = synchronized(lock) {
            val current = localRecordingsLocked()
            store.prune(retentionDays())
            reconcileManualStatusesLocked(source = current.ledger)
            Triple(current, policyRevision, voiceprint())
        }
        if (!allowed()) return AudioDrainOutcome()
        val dir = models.current() ?: return AudioDrainOutcome()
        val local = engine ?: AcceleratedSpeechEngine(LocalSpeechEngine(context, dir), context, qnnModels.current()) { status ->
            accelerationFallback = status == QNN_UNAVAILABLE || status == QNN_INTERRUPTED
        }.also { engine = it }
        val quality = LocalQualityEngine(local,
            selected = { app.vault.transcriptionSettings().precise },
            open = { PreciseSession.open(context) }, vocabulary = ::transcriptionVocabulary)
        val speech = CloudSpeechEngine(
            quality,
            target = { runCatching { app.vault.transcriptionSettings().target() }.getOrNull() },
            client = cloudTranscription,
            logFailure = { android.util.Log.w("TacitCloudTranscription", it) },
        )
        val destination = runCatching { app.vault.operationDestination() }.getOrNull()
        var retry = false
        var hadFailure = false
        val deferred = try {
            AudioProcessor(available.store, lock, speech, voiceprint, pendingWrites = pendingWrites, journal = { observe ->
                if (destination != null) app.vault.withOperationJournal(destination, observe)
            }, retentionDays = ::retentionDays, transcribing = { transcribing.value = it }, onClipFailure = { retryable ->
                hadFailure = true
                retry = retry || retryable
            }).drain(
                allowed = { allowed() && token == generation && policy == policyRevision },
                waitForNext = ::waitForNext,
                skipConversation = { it in pendingDeletes },
                onManualStatus = { id, status ->
                    manualTranscriptions.update { if (status == null) it - id else it + (id to status) }
                },
            ) { p ->
                app.vault.ingest(Draft(source = AUDIO_SOURCE, title = STORED_CONVERSATION_TITLE, body = p.body,
                    start = p.start, end = p.end,
                    sourceRef = "audio:${p.clipId}", method = "asr", conversationScene = p.conversationScene),
                    offset = p.offset, freshMicrophone = p.freshMicrophone)
            }
        } finally {
            quality.close()
            synchronized(lock) { reconcileManualStatusesLocked(source = available.ledger) }
            changed()
        }
        reportProcessingProblem(token, R.string.audio_processing_failed, failed = hadFailure)
        return AudioDrainOutcome(deferred, retry)
    }
    fun sample(id: String): SpeakerSample? {
        barrier.require()
        val local = localRecordingsLocked()
        return pickSpeakerSample(local.previewClips(retentionDays()), id, local.store::exists)
    }

    fun play(request: SamplePlayback.Request, pcm: FloatArray, expiresAt: Long? = null) {
        val shorts = ShortArray(pcm.size) { (pcm[it].coerceIn(-1f, 1f) * 32767).toInt().toShort() }
        val track = try {
            AudioTrack.Builder().setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(shorts.size * 2).build().also { track ->
                    try { check(track.write(shorts, 0, shorts.size) == shorts.size) }
                    catch (error: Exception) { track.release(); throw error }
                }
        } finally { shorts.fill(0) }
        val handler = Handler(context.mainLooper)
        val expires = Runnable { playback.finish(request) }
        playback.play(request, start = {
            track.setPlaybackPositionUpdateListener(object : AudioTrack.OnPlaybackPositionUpdateListener {
                override fun onMarkerReached(track: AudioTrack) = playback.finish(request)
                override fun onPeriodicNotification(track: AudioTrack) = Unit
            }, handler)
            check(track.setNotificationMarkerPosition(pcm.size) == AudioTrack.SUCCESS)
            if (expiresAt != null) {
                val remaining = expiresAt - System.currentTimeMillis()
                check(remaining > 0)
                handler.postDelayed(expires, remaining)
            }
            track.play()
        }, close = {
            handler.removeCallbacks(expires)
            runCatching { track.stop() }
            track.release()
        })
    }
    companion object {
        private const val FILE_RECONCILE_DELAY_SECONDS = 60L
        @Volatile private var instance: AudioRuntime? = null
        // An in-app clear stops the old service without changing the user's recording intent.
        // Notify the foreground Activity even if it stayed resumed throughout the operation.
        val completedClears = MutableStateFlow(0L)
        fun stopping() = instance?.let { !it.requested && it.recording } == true
        /** Tacit is on screen. Set without creating the runtime. */
        @Volatile var watched = false
        fun invalidateTranscript(recordId: String) {
            instance?.playback?.stopTranscript { it.recordId == recordId }
        }
        /** Whether capture is wanted or running in this process, without creating the runtime. */
        fun capturing(): Boolean = instance?.let { it.requested || it.recording } == true
        fun get(context: Context): AudioRuntime = instance ?: synchronized(this) {
            instance ?: AudioRuntime(context.applicationContext as TacitApp).also { instance = it }
        }
    }
}

/** A lost recording outranks a processing failure: processing retries and reports again, the lost audio does not. */
internal fun recordingProblemAfter(current: Int?, problem: Int, failed: Boolean): Int? = when {
    failed -> if (current == R.string.recording_save_failed) current else problem
    current == problem -> null
    else -> current
}

internal fun recordingStatus(recording: Boolean, silenced: Boolean, playingOut: Boolean, message: Int?): Int? = when {
    recording && silenced -> R.string.recording_mic_busy
    recording && playingOut -> R.string.recording_speaker_playing
    else -> message
}
