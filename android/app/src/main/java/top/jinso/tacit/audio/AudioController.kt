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
import top.jinso.tacit.data.operationScope
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

internal const val STORED_CONVERSATION_TITLE = "对话记录"

/** All futures run off main. Observe completion on the UI dispatcher. Never call Future.get on UI. */
class AudioController internal constructor(
    runtimeProvider: Lazy<AudioRuntime>,
    private val deleteHistoryAudio: (String) -> CompletableFuture<Unit> = { runtimeProvider.value.deleteHistoryAudio(it) },
) {
    constructor(context: Context) : this(lazy { AudioRuntime.get(context) })

    private val runtime by runtimeProvider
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
            check(!runtime.recording) { "录音正在停止，请稍后重试" }
            runtime.requested = true
            runtime.newSession()
            runtime.message = null
            runtime.processingProblem = null
            try {
                activity.startForegroundService(Intent(activity, AudioRecorderService::class.java)
                    .putExtra("generation", runtime.generation))
            } catch (e: Exception) { runtime.requested = false; runtime.report(R.string.recording_start_failed); throw e }
        }
    }
    fun stop(discardPending: Boolean = false) {
        val token = synchronized(runtime.control) {
            val token = runtime.generation
            runtime.requested = false
            if (discardPending) runtime.newSession(discard = true)
            runtime.message = null
            runtime.processingProblem = null
            token
        }
        fun stopCapture() {
            // Wake a blocking read or retry even if the main thread is about to wait on disk.
            runtime.stopMicrophone?.invoke()
            runtime.context.stopService(Intent(runtime.context, AudioRecorderService::class.java))
            if (android.os.Build.VERSION.SDK_INT >= 34) CallTrial.stopAll()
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
    internal val retryTranscriptionRejected get() = runtime.retryTranscriptionRejected.asSharedFlow()
    internal fun state(): AudioState {
        val recording = runtime.recording
        return AudioState(recording, modelsReady(), if (runtime.storagePaused) R.string.recording_storage_paused else recordingStatus(
            recording, runtime.silenced && !CallTrial.receiving, runtime.playingOut && !CallTrial.receiving,
            if (recording) runtime.processingProblem else runtime.message,
        ), runtime.store.saveGaps.pending, stopWarning())
    }
    internal fun dismissSaveGaps(seen: List<AudioSaveGap>) = runtime.read {
        synchronized(runtime.lock) { runtime.store.saveGaps.dismiss(seen) }
        runtime.changed()
    }
    internal fun modelsReady() = runtime.models.current() != null
    /** Wait for migrated settings without scanning or pruning recordings on every home row refresh. */
    internal fun savedRetentionDays() = runtime.read { runtime.retentionDays() }
    /** The phone's own retention (editable at any time, 0 = forever) and what is stored now. */
    internal fun retentionSettings(): CompletableFuture<Pair<Int, AudioStorageUsage>> = runtime.read {
        synchronized(runtime.lock) {
            runtime.retentionDays() to runtime.queries.storageUsage().copy(
                packedModels = runtime.models.current()?.let(PackedSpeechModels::packed) == true ||
                    LocalTranscription.packed(runtime.app))
        }
    }
    /** Completes once the one-time upgrade to phone-owned retention and "me" is durable; failures are not success. */
    internal fun ensureLocalAudioInitialized(): CompletableFuture<Unit> = runtime.read { runtime.requestRelisten() }
    internal fun hasLocalVoice(): CompletableFuture<Boolean> = runtime.read {
        synchronized(runtime.lock) { runtime.queries.hasLocalVoice() }
    }
    fun retentionDays(): Int = runtime.retentionDays()
    internal fun refreshRetainedAudio() = runtime.changed()
    /** Unanalyzed PCM has no conversation to open yet. Never create a fake scene for it. */
    internal fun oldestUnprocessedCapture() = runtime.read {
        synchronized(runtime.lock) {
            runtime.store.clips().asSequence().filter {
                microphoneClip(it) && !it.optBoolean("analyzed") && it.transcriptionConversationId().isEmpty()
            }.minOfOrNull { it.getLong("start") }
        }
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
    fun listClips(): CompletableFuture<List<AudioClip>> = runtime.read {
        synchronized(runtime.lock) { runtime.queries.listClips() }
    }
    fun listConversations(): CompletableFuture<List<AudioConversation>> = runtime.read {
        synchronized(runtime.lock) {
            runtime.queries.listConversations().also { runtime.reconcileManualStatusesLocked(preserveRunning = true) }
        }
    }
    /**
     * Conversations from the transcript list alone (the index database's narrow transcript index), read on the
     * caller's thread so it never queues behind a cold index load or the one-time migration. Null once the full
     * index is loaded: [listConversations] is then as quick and complete.
     */
    internal fun conversationsBeforeIndex(): List<AudioConversation>? =
        runtime.store.transcriptsBeforeIndex()?.let(::transcriptConversations)
    fun conversationAudioAvailable(conversationId: String): CompletableFuture<Boolean> = runtime.read {
        synchronized(runtime.lock) { runtime.queries.conversationAudioAvailable(conversationId) }
    }
    fun transcribeConversation(conversationId: String, clipIds: Set<String>): CompletableFuture<Unit> =
        runtime.confirmConversation(conversationId, clipIds)
    fun retryConversationTranscription(conversationId: String): CompletableFuture<Unit> =
        runtime.retryConversation(conversationId)
    fun deleteConversationAudio(conversationId: String): CompletableFuture<DeleteConversationAudioResult> =
        runtime.deleteConversationAudio(conversationId)
    /** Permanently deletes this phone's recordings and their text from [from] until now. */
    fun deleteSince(from: Long): CompletableFuture<Unit> = runtime.deleteSince(from)
    fun restoreIgnoredCandidates(): CompletableFuture<Int> =
        runtime.restoreIgnoredCandidates()
    fun renderTranscript(recordId: String, fallbackBody: String): CompletableFuture<String> = runtime.read {
        synchronized(runtime.lock) { runtime.ledger.render(recordId, fallbackBody, runtime.voiceprint()) }
    }
    internal fun refineRecording(roots: Set<String>, allowDownload: Boolean) = runtime.preparePrecise(roots, allowDownload)
    internal fun usePrecise(allowDownload: Boolean) = runtime.preparePrecise(null, allowDownload)
    internal fun preciseModelPreview() = runtime.preciseModelPreview()
    internal fun releasePreciseModel(preview: PreciseModelPreview) = runtime.releasePreciseModel(preview)
    internal fun takeRefineResult(state: SpeechPreparationState) = runtime.preparation.takeRefineResult(state)
    internal fun transcriptDetails(records: Map<String, String>, includeAudio: Boolean = true) = runtime.read {
        synchronized(runtime.lock) {
            runtime.ledger.renderDetails(records, runtime.voiceprint(), runtime.retentionDays(),
                hasPlayableRecord = runtime.app.vault::hasPlayableAudioTranscript, includeAudio = includeAudio).let { details ->
                if (!PHONE_RELISTEN_ENABLED || !includeAudio) details else details.mapValues { (root, detail) ->
                    detail.copy(relisten = runtime.app.vault.phoneRelistenLines(root))
                }
            }
        }
    }
    fun macVoiceKnown(): CompletableFuture<Boolean> = runtime.read {
        synchronized(runtime.lock) { runtime.queries.macVoiceKnown() }
    }
    fun listSpeakers(includeIgnored: Boolean = false): CompletableFuture<List<AudioSpeaker>> = runtime.read {
        runtime.store.preloadIndex()
        runtime.queries.listSpeakers(includeIgnored, runtime.lock)
    }
    internal fun namedSpeakerEvidence(): CompletableFuture<Map<String, Set<String>>> =
        runtime.read { runtime.namedSpeakerEvidence() }
    fun markMe(id: String): CompletableFuture<Unit> {
        runtime.invalidatePolicy()
        return runtime.change {
            synchronized(runtime.lock) { runtime.ledger.markMe(id) }
            // Confirm as soon as the voice is durable, even when hours of retained speech are eligible.
            runtime.schedule()
        }
    }
    internal fun unmarkMe(id: String): CompletableFuture<VoiceMarkUndo> {
        runtime.invalidatePolicy()
        return runtime.change { synchronized(runtime.lock) { runtime.ledger.unmarkMe(id) } }
    }
    internal fun undoUnmarkMe(undo: VoiceMarkUndo): CompletableFuture<Unit> {
        runtime.invalidatePolicy()
        return runtime.change {
            synchronized(runtime.lock) { runtime.ledger.undoUnmarkMe(undo) }
            runtime.schedule()
        }
    }
    fun renameSpeaker(id: String, name: String?): CompletableFuture<Unit> = runtime.change {
        synchronized(runtime.lock) { runtime.ledger.rename(id, name) }
    }
    fun setIgnored(id: String, ignored: Boolean): CompletableFuture<Unit> {
        runtime.invalidatePolicy()
        return runtime.change { synchronized(runtime.lock) { runtime.ledger.ignore(id, ignored) } }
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
    fun prune(): CompletableFuture<Unit> = runtime.change {
        runtime.store.preloadIndex()
        synchronized(runtime.lock) {
            runtime.pruneAudioLocked(runtime.retentionDays())
        }
    }
    /** Returns the number of clips needing confirmation, or zero after the new setting was saved. */
    internal fun saveLocalRetention(days: Int, approvedDeletions: Int = 0): CompletableFuture<Int> = runtime.change {
        synchronized(runtime.lock) {
            val prefs = runtime.app.prefs
            val now = System.currentTimeMillis()
            // Unindexed PCM and unreadable metadata expire by file time and count too.
            val clipStarts = runtime.store.retentionTimes().asSequence()
            val deletions = AudioPolicy.shorteningDeletionCount(prefs.retentionDays, days, now, clipStarts)
            if (deletions > approvedDeletions) return@synchronized deletions

            prefs.retentionDays = days
            check(prefs.retentionDays == days)
            runtime.pruneAudioLocked(days, now)
            0
        }
    }
    /**
     * Removes recordings and voices, "me" included; already saved History is managed by Vault/UI separately.
     * Afterwards no pairing or sync can bring a seeded voice back; "me" can only be confirmed again on the phone.
     */
    fun clearAudio(): CompletableFuture<Unit> {
        synchronized(runtime.control) {
            check(!runtime.clearingAudio)
            runtime.clearingAudio = true
        }
        fun finished() {
            runtime.clearingAudio = false
            AudioRuntime.completedClears.update { it + 1 }
        }
        return try {
            stop(discardPending = true)
            stopPlayback()
            runtime.invalidatePolicy()
            runtime.change {
                synchronized(runtime.lock) {
                    runtime.playback.stop()
                    runtime.store.clear()
                }
            }.whenComplete { _, _ -> finished() }
                // Cancelling the caller's wait must never cancel cleanup of the recording gate.
                .thenApply { it }
        } catch (error: Throwable) {
            finished()
            throw error
        }
    }
    /** Call before/with Vault deletion. Purges entire containing clip so backfill cannot recreate it. */
    fun deleteRecordAudio(recordId: String): CompletableFuture<Unit> = deleteHistoryAudio(recordId)
    internal val playingSpeaker get() = runtime.playback.speaker
    fun playSample(id: String) = playPreview(id) { clips -> runtime.sample(id, clips) }

    fun playConversationSample(conversationId: String, clipIds: Set<String>) =
        playPreview(conversationPlaybackKey(conversationId)) { clips ->
            runtime.ledger.conversationSample(conversationId, clips, clipIds)
        }

    private fun playPreview(key: String, pick: (List<JSONObject>) -> SpeakerSample?): CompletableFuture<Unit> {
        val request = runtime.playback.toggle(key) ?: return CompletableFuture.completedFuture(Unit)
        return runtime.read {
            val (pcm, deadline) = synchronized(runtime.lock) {
                val days = runtime.retentionDays()
                val clips = runtime.previewClips(days)
                val span = requireNotNull(pick(clips)) { "试听已过保留期" }
                val start = clips.first { it.audioClipId() == span.clipId }.getLong("start")
                runtime.playback.selectClip(request, span.clipId, span.tail?.clipId)
                span.read(runtime.store) to AudioPolicy.expiresAt(start, days)
            }
            try { runtime.play(request, pcm, deadline) } finally { pcm.fill(0f) }
        }.whenComplete { _, error -> if (error != null) runtime.playback.finish(request) }
    }

    fun stopPlayback() = runtime.playback.stop()
    internal fun stopSamplePlayback() = runtime.playback.stopSample()
    internal fun stopTranscriptPlayback(owner: Any) = runtime.playback.stopOwned(owner)

    internal fun playTranscript(target: TranscriptAudio, owner: Any): CompletableFuture<Unit> {
        val request = runtime.playback.toggle(target.key, owner, target) ?: return CompletableFuture.completedFuture(Unit)
        return runtime.read {
            synchronized(runtime.lock) {
                if (!runtime.playback.isActive(request)) return@synchronized
                val vault = runtime.app.vault
                val retained = requireNotNull(runtime.ledger.retainedUtterance(
                    target, runtime.retentionDays(), vault::hasPlayableAudioTranscript,
                ))
                val all = runtime.store.pcm(target.clipId)
                val samples = try {
                    runtime.store.joinAudio(all, target.startSample, target.endSample, target.continuation)
                } finally { all.fill(0f) }
                try {
                    synchronized(vault) {
                        // Start in the same critical section as a correction or withdrawal.
                        check(vault.hasPlayableAudioTranscript(target.clipId, target.recordId))
                        runtime.play(request, samples, retained.expiresAt)
                    }
                } finally { samples.fill(0f) }
            }
        }.whenComplete { _, error ->
            if (error != null) {
                runtime.playback.finish(request)
                runtime.changed()
            }
        }
    }
}

internal class AudioRuntime private constructor(val context: Context) {
    val app = context.applicationContext as TacitApp
    /** Guards recordings and voices; the worker may hold it for seconds (the one-time index migration). */
    val lock = Any()
    /** Guards only requested/generation and the recording start handshake; held for microseconds, safe on main. */
    val control = Any()
    val playback = SamplePlayback()
    private val barrier = LocalAudioBarrier(lock, ::initializeLocked)
    val store = EncryptedAudioStore(context, { id ->
        playback.stopClip(id)
        playback.stopTranscript { it.continuation?.clipId == id }
    }, voiceSweepAllowed = { barrier.done }, segmentIdle = { app.vault.segmentJournal.status() == null })
    internal val segmentDelete by lazy { SegmentDeleteAudio(store, app.vault, lock) }
    val ledger = AudioLedger(store)
    val queries = AudioQueries(store, ledger, ::retentionDays, ::voiceprint)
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

    @Volatile private var activityAudioPending = false

    /** Only this phone's setting decides automatic expiry; a computer's value never does. */
    fun retentionDays(): Int = app.prefs.retentionDays

    /**
     * Every statistic, playback, processing pass, sync, disconnect and removal passes here first. The first call
     * upgrades from the computer-following settings; see [migrateLocalAudio]. Throws if the upgrade cannot be saved.
     */
    fun requireInitialized() {
        barrier.require()
        if (activityAudioPending) synchronized(lock) { finishActivityAudioDeletionLocked() }
    }

    private fun initializeLocked() {
        val settings = object : LocalAudioSettings {
            override var retentionDays: Int
                get() = app.prefs.retentionDays
                set(value) { app.prefs.retentionDays = value }
            override var localAudioVersion: Int
                get() = app.prefs.localAudioVersion
                set(value) { app.prefs.localAudioVersion = value }
        }
        // Read the old cache before the store loads, so nothing can be judged without the old "me".
        val vault = app.vault
        val upgraded = initializeLocalAudio(store, settings, vault::syncConnection, vault::retireLegacyAudioPolicy,
            vault::retirePendingAudioSeed, ::seedAdopted)
        activityAudioPending = vault.pendingActivityAudio().isNotEmpty()
        store.saveGaps.load()
        val restored = store.recoverDailyAudio(retentionDays(), System.currentTimeMillis(), ::initialAudioStage)
        if (!restored) report(R.string.recording_tail_failed)
        if (upgraded) invalidatePolicy()
        if (upgraded || store.saveGaps.pending.isNotEmpty()) changed()
        scheduleFileReconcile(retryDaily = !restored)
    }

    private val maintenance = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "tacit-audio-files").apply { priority = Thread.MIN_PRIORITY; isDaemon = true }
    }
    private val dailyWrites = DailyAudioWrites(maintenance)

    /**
     * Once per process, well after startup: forget clips whose PCM is gone and delete PCM no clip lists. Both only
     * follow a crash between two writes; the first screen never waits for this directory scan.
     */
    private fun scheduleFileReconcile(retryDaily: Boolean) {
        maintenance.schedule({
            runCatching {
                store.preloadIndex()
                synchronized(lock) {
                    if (retryDaily) {
                        val restored = store.recoverDailyAudio(retentionDays(), System.currentTimeMillis(), ::initialAudioStage)
                        if (restored && message == R.string.recording_tail_failed) message = null
                    }
                    store.reconcileFiles()
                }
                if (retryDaily) { changed(); schedule() }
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

    /** Caller holds [lock]. Use the same clock reading as a retention confirmation. */
    fun pruneAudioLocked(days: Int, now: Long = System.currentTimeMillis()) {
        store.prune(days, now)
        store.sweep()
        reconcileManualStatusesLocked()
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

    /**
     * A computer's explicit cleanup: recordings before [before] and the conversations in [refs]. Nothing else: no
     * retention, no stopping unrelated playback. An empty request touches nothing, not even running playback.
     */
    fun applyExplicitCleanup(before: Instant?, refs: Set<String>) {
        requireInitialized()
        if (before == null && refs.isEmpty()) return
        synchronized(lock) {
            invalidatePolicy()
            val beforeMillis = before?.toEpochMilli()
            // Acknowledging a computer's purge must also fence audio still in the microphone or
            // waiting behind transcription. A fast clock on the computer cannot mute future input.
            if (beforeMillis != null) pendingWrites.forget(Long.MIN_VALUE, minOf(beforeMillis, System.currentTimeMillis()))
            fun removes(id: String): Boolean {
                val clip = store.clip(id) ?: return true
                return (beforeMillis != null && clip.getLong("start") < beforeMillis) ||
                    clip.optString("conversation") in refs || app.vault.audioSourceRef(id) in refs
            }
            playback.stopTranscript { target -> target.usesClip(::removes) }
            playback.stopSampleUsing(::removes)
            store.applyExplicitCleanup(beforeMillis, refs, app.vault::audioSourceRef)
            reconcileManualStatusesLocked()
        }
        changed()
        schedule()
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
            store.deleteRecord(deletion.id) { clip -> app.vault.audioSourceRef(clip) == deletion.sourceRef }
        }
        persist()
        changed()
    }

    /** Caller holds [lock]. The encrypted queue was committed with all of the record tombstones. */
    fun markActivityAudioPendingLocked() {
        activityAudioPending = true
    }

    fun finishActivityAudioDeletionLocked() {
        if (!activityAudioPending) return
        val vault = app.vault
        val deletions = vault.pendingActivityAudio()
        val ids = deletions.mapTo(HashSet()) { it.id }
        val refs = deletions.mapNotNullTo(HashSet()) { it.sourceRef }
        val clips = store.transcripts().filter { it.getString("recordId") in ids }
            .mapTo(HashSet()) { it.getString("clipId") }
        fun matches(clip: String) = clip in clips || vault.audioSourceRef(clip) in refs
        playback.stopTranscript { it.recordId in ids || it.usesClip(::matches) }
        playback.stopSampleUsing(::matches)
        // Throws while the deletion cannot finish (the index log not emptied): the pending deletion stays queued.
        store.deleteRecords(ids, ::matches)
        vault.finishActivityAudioDeletion(ids)
        activityAudioPending = false
        changed()
    }

    fun deleteHistoryAudio(recordId: String): CompletableFuture<Unit> {
        playback.stop()
        return change {
            synchronized(lock) {
                playback.stopTranscript { it.recordId == recordId }
                store.deleteRecord(recordId)
            }
        }
    }

    fun deleteConversationAudio(conversationId: String): CompletableFuture<DeleteConversationAudioResult> {
        playback.stop()
        pendingDeletes.add(conversationId)
        invalidatePolicy()
        return change {
            try {
                synchronized(lock) {
                    val result = store.deleteConversationAudio(conversationId)
                    manualTranscriptions.update { it - conversationId }
                    result
                }
            } finally {
                pendingDeletes.remove(conversationId)
            }
        }
    }

    fun deleteSince(from: Long): CompletableFuture<Unit> {
        val until = System.currentTimeMillis()
        // Set first: audio still held by the microphone thread or queued for saving must not come back afterwards.
        pendingWrites.forget(from, until)
        playback.stop()
        invalidatePolicy()
        return change {
            val complete = synchronized(lock) {
                playback.stopTranscript { true }
                store.deleteBetween(from, until).also { reconcileManualStatusesLocked() }
            }
            // A damaged, unindexed stop-time file must not strand the other transcripts.
            app.sync.withdrawTimelineRecords(app.vault.deleteRecordings(from, until))
            if (!complete) throw CorruptAudioFile()
        }
    }

    fun confirmConversation(conversationId: String, clipIds: Set<String>): CompletableFuture<Unit> {
        invalidatePolicy()
        return change {
            synchronized(lock) {
                store.prune(retentionDays())
                ledger.confirmConversation(conversationId, clipIds)
                reconcileManualStatusesLocked()
            }
            schedule()
        }
    }

    /** Rebuild waiting and failed statuses from retained clips, including after a process restart. */
    fun reconcileManualStatusesLocked(preserveRunning: Boolean = false) {
        val statuses = ledger.pendingTranscriptionStatuses()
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
        return change {
            synchronized(lock) {
                try {
                    store.prune(retentionDays())
                    ledger.retryConfirmedClips(conversationId, recordingEnabled = allowed(),
                        modelsReady = models.current() != null, mac = voiceprint())
                } catch (rejected: AudioRetryRejected) {
                    retryTranscriptionRejected.tryEmit(rejected.messageId)
                    throw rejected
                }
                reconcileManualStatusesLocked()
            }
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
    fun relistenBusy() = firstPassActive || drains.busy || !allowed()
    fun requestRelisten() {
        if (PHONE_RELISTEN_ENABLED && !relistenBusy()) relistenWorker.request()
    }
    private val pendingDeletes = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val pendingWrites = PendingAudioWrites()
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
        pendingWrites.reserve()?.let { return it }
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
            maintenance.execute {
                requireInitialized()
                synchronized(lock) {
                    if (pause.discardEpoch == session.discardEpoch && allowed() && !isForgotten(pause.start, end)) {
                        store.saveGaps.failed(pause.start, end)
                    }
                }
                changed()
            }
        }
        changed()
        return true
    }
    /** Whether audio from this period was deleted by the user while it was still being captured or saved. */
    fun isForgotten(start: Long, end: Long) = pendingWrites.isForgotten(start, end)
    @Volatile var stopMicrophone: (() -> Unit)? = null
    @Volatile var requested = false
    val changes = MutableStateFlow(0L)
    val manualTranscriptions = MutableStateFlow<Map<String, ManualTranscriptionStatus>>(emptyMap())
    val transcribing = MutableStateFlow<String?>(null)
    val retryTranscriptionRejected = MutableSharedFlow<Int>(extraBufferCapacity = 1)
    fun changed() = changes.update { it + 1 }
    @Volatile var activeCaptureRun: String? = null
    @Volatile var clearingAudio = false
    @Volatile var recording = false
        set(value) { field = value; changed() }
    @Volatile var silenced = false
    @Volatile var playingOut = false
    @Volatile private var session = CaptureSession()
    val generation get() = session.generation
    /** Writers hold control. Capture and disk workers each read one immutable snapshot. */
    fun newSession(discard: Boolean = false) { session = session.next(discard) }
    fun beginCall(run: String) {
        session = session.separateCall()
        activeCaptureRun = run
    }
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
    fun dailyBuffer(token: Long, takeReservation: () -> PendingAudioWrites.Reservation): DailyAudioBuffer {
        var draft: DailyAudioWrites.Draft? = null
        fun takeDraft() = draft.also { draft = null }
        return DailyAudioBuffer(
            begin = { synchronized(control) { activeCaptureRun = it } },
            save = { pcm, start, run, frame, tail ->
                captured(pcm, start, token, run, takeReservation(), final = tail, firstFrame = frame, draft = takeDraft())
            },
            finished = ::captureFinished,
            cancel = { discardDraft(takeDraft()) },
            protect = { pcm, size, start, run, frame ->
                val captured = session
                if (captured.generation == token) {
                    val current = draft ?: dailyWrites.Draft(DailyBlock(start, run, frame, captured.dailyId, null))
                        .also { draft = it }
                    current.protect(pcm, size) { offset, part ->
                        protectDaily(current, captured.discardEpoch, offset, part)
                    }
                }
            },
        )
    }

    private fun protectDaily(draft: DailyAudioWrites.Draft, epoch: Long, offset: Int, part: ShortArray) {
        requireInitialized()
        synchronized(lock) {
            val block = draft.block
            val end = block.start + (offset + part.size) * 1000L / SAMPLE_RATE
            if (draft.closed || epoch != session.discardEpoch || !allowed() || isForgotten(block.start, end)) return
            val header = if (offset == 0) {
                check(store.canStageDailyAudio())
                block.copy(scope = app.vault.operationDestination()?.let(::operationScope))
            } else block
            store.dailyJournal.append(header, offset, part)
        }
    }

    private fun discardDraft(draft: DailyAudioWrites.Draft?) {
        if (draft == null) return
        draft.closed = true
        maintenance.execute { synchronized(lock) { store.dailyJournal.remove(draft.block.id) } }
    }

    /**
     * Called on the capture thread. Encryption and disk writes happen on the worker so a slow write
     * can never stall AudioRecord and drop audio; the caller may reuse [pcm] as soon as this returns.
     */
    fun captured(pcm: ShortArray, start: Long, token: Long, captureRun: String,
        reservation: PendingAudioWrites.Reservation, final: Boolean = false,
        firstFrame: Long? = null, call: CallRun? = null, draft: DailyAudioWrites.Draft? = null) {
        val captured = session
        fun discard() {
            reservation.close()
            discardDraft(draft)
        }
        if (token != captured.generation || !allowed()) return discard()
        // A full block can have passed the final input check just before Stop.
        // Only that retiring input may seal it. Never accept an unrelated or stale run.
        if (!requested && !final && activeCaptureRun != captureRun) return discard()
        val end = start + (pcm.size * 1000L / SAMPLE_RATE).coerceAtLeast(1)
        fun keep() = captured.discardEpoch == session.discardEpoch && allowed() && !isForgotten(start, end)
        if (!keep()) return discard()
        val captureElapsed = SystemClock.elapsedRealtime().takeUnless { final }
        pendingWrites.enqueuePcm(worker, captureRun, start, pcm, captured, { session }, ::schedule, reservation) { copy ->
            var saved = false
            try {
                if (!keep()) return@enqueuePcm
                val destination = runCatching { app.vault.operationDestination() }.getOrNull()
                val scope = destination?.let(::operationScope)
                // Normal stop + restart cannot revoke the previous session's unfinished writes.
                requireInitialized()
                store.preloadIndex()
                val clip = synchronized(lock) {
                    if (keep()) {
                        store.add(copy, start, scope, captureRun, captureElapsed,
                            id = draft?.block?.id ?: java.util.UUID.randomUUID().toString(),
                            firstFrame = firstFrame, call = call, dailySession = draft?.block?.session ?: captured.dailyId,
                            initialStage = initialAudioStage()).also {
                            saved = true
                            if (draft != null) {
                                draft.closed = true
                                store.dailyJournal.remove(it)
                            }
                        }
                    } else null
                }
                if (clip == null) return@enqueuePcm
                synchronized(lock) { store.saveGaps.flush() }
                reportProcessingProblem(token, R.string.recording_save_failed, failed = false)
                if (destination != null && scope != null) {
                    app.vault.withOperationJournal(destination) {
                        audioCaptured(clip, copy.size * 1000L / SAMPLE_RATE, scope, System.currentTimeMillis())
                    }
                }
            } catch (error: Throwable) {
                // A failure in diagnostics after a successful save is not missing audio. A failed
                // stop-time write, on the other hand, must remain visible even after a restart.
                if (!saved && keep()) {
                    synchronized(lock) { if (keep()) store.saveGaps.failed(start, end) }
                    reportProcessingProblem(token, R.string.recording_save_failed, failed = true)
                }
                throw error
            } finally {
                if (!saved && !keep()) discardDraft(draft)
                changed()
            }
        }
    }

    fun callOutcome(run: CallRun, levels: CallLevels) {
        submit {
            synchronized(lock) { store.saveCallOutcome(run, levels) }
            changed()
        }
    }

    fun captureFinished(run: String) {
        // Queue behind the final write so the previous clip can see that tail before flushing.
        submit {
            synchronized(control) { if (activeCaptureRun == run) activeCaptureRun = null }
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
            tailHandler.removeCallbacks(retryDrain)
            try {
                outcome = drain()
                recovery.succeeded()
            } catch (error: Throwable) {
                reportProcessingProblem(token, R.string.audio_processing_failed, failed = true)
                if (error is Exception && token == generation && policyAtStart == policyRevision &&
                    allowed() && models.current() != null) recovery.failed(error)
                throw error
            } finally {
                val restarted = drains.finish(token)
                if (restarted && requested && allowed() && models.current() != null) schedule()
                // A new segment or voiceprint can arrive while processing the current snapshot.
                outcome?.let { completed ->
                    tailHandler.removeCallbacks(retryTail)
                    val deferred = completed.deferred
                    if (allowed() && models.current() != null && synchronized(lock) {
                            completed.retry || policyAtStart != policyRevision || store.clips().any {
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
        requireInitialized()
        store.preloadIndex()
        val (policy, voiceprint) = synchronized(lock) {
            store.prune(retentionDays())
            reconcileManualStatusesLocked()
            policyRevision to voiceprint()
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
            AudioProcessor(store, lock, speech, voiceprint, pendingWrites = pendingWrites, journal = { observe ->
                if (destination != null) app.vault.withOperationJournal(destination, observe)
            }, transcribing = { transcribing.value = it }, onClipFailure = { retryable ->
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
            synchronized(lock) { reconcileManualStatusesLocked() }
            changed()
        }
        reportProcessingProblem(token, R.string.audio_processing_failed, failed = hadFailure)
        return AudioDrainOutcome(deferred, retry)
    }
    fun previewClips(days: Int = retentionDays()): List<JSONObject> {
        val now = System.currentTimeMillis()
        return store.clips().filterNot { AudioPolicy.expired(it.getLong("start"), now, days) }
    }
    fun sample(id: String, clips: List<JSONObject> = previewClips()) = pickSpeakerSample(clips, id, store::exists)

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
            instance ?: AudioRuntime(context.applicationContext).also { instance = it }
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
