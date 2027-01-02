package top.jinso.tacit.audio

import android.content.Context
import android.system.Os
import android.system.OsConstants
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Log
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.security.KeyStore
import java.time.LocalDate
import java.util.TreeSet
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.BadPaddingException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import top.jinso.tacit.BuildConfig
import top.jinso.tacit.data.ExplicitAudioHold
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.data.atomicCopyPaths
import top.jinso.tacit.data.reclaimFiles
import top.jinso.tacit.data.storedBytes

/**
 * Both PCM and the metadata/voiceprint index are authenticated ciphertext before disk I/O.
 *
 * Raw files use version 2: AES-256-GCM under a random data key, which is itself wrapped by the Keystore key
 * in `data-key.wrap`. One Keystore operation per process instead of one per file: decrypting ~1900 item
 * files through Keystore took ~24 s on a real phone and held [AudioRuntime.lock] the whole time
 * (2026-11-23). Versions 1 (Keystore) and 3 (DEFLATE) remain readable. Only PCM uses v4/v5.
 *
 * The index (clip metadata, voices, transcripts, conversations, "me") lives in [AudioIndexDb], keyed from the
 * same data key. Older installs kept it in `index.enc` plus one `<id>.meta.enc` per clip and one
 * `<id>.speaker.enc` per voice; the first index load migrates them (see [buildMigration]).
 */
internal interface AudioStore {
    /**
     * Live clip objects in load order (by start, then capture order). Change one, then [saveClip] or [commit] it.
     * The query helpers below return the same objects, so callers never read or write the index document itself.
     */
    fun clips(): List<JSONObject>
    fun clip(id: String): JSONObject? = clips().firstOrNull { it.audioClipId() == id }
    fun clipsOf(conversationId: String): List<JSONObject> = clips().filter { it.optString("conversation") == conversationId }
    /** Clips whose audio overlaps [from, until). */
    fun clipsBetween(from: Long, until: Long): List<JSONObject> =
        clips().filter { it.getLong("start") < until && it.audioEnd() > from }
    fun speakers(): List<JSONObject>
    fun speaker(id: String): JSONObject? = speakers().firstOrNull { it.getString("id") == id }
    /** Holds a new voice in memory; [saveSpeakers] or [commit] persists it. */
    fun addSpeaker(speaker: JSONObject)
    fun transcripts(): List<JSONObject>
    /** Live ID set for duplicate checks under the audio lock. Null when the index is incomplete. */
    fun indexedTranscriptIds(): Set<String>? = null
    /** The transcript with this record ID, or null when there is none or more than one (callers then refuse). */
    fun transcript(recordId: String): JSONObject? = transcripts().singleOrNull { it.getString("recordId") == recordId }
    fun transcriptsOf(conversationId: String): List<JSONObject> =
        transcripts().filter { it.getString("conversationId") == conversationId }
    /** Adds a published transcript; the next [save] or [commit] persists it. */
    fun addTranscript(row: JSONObject)
    fun conversations(): List<JSONObject>
    fun conversation(id: String): JSONObject? = conversations().firstOrNull { it.getString("id") == id }
    /** Holds a new conversation in memory; the next [save] or [commit] persists it. */
    fun addConversation(conversation: JSONObject)
    /** This phone's own "me" state ([LOCAL_VOICE]); null when never written. */
    fun localVoiceState(): JSONObject?
    /** Replaces the "me" state in memory; the next [save] or [commit] persists it. */
    fun setLocalVoiceState(state: JSONObject?)
    /** Ordinary processing, voice matching and backup. Playback can outlive these permissions. */
    fun exists(id: String): Boolean
    fun retainedForPlayback(id: String): Boolean = false
    /** A selected file is hidden temporarily, but may hold the end of another clip's sentence. */
    val deletingClips: Set<String> get() = emptySet()
    /** Unavailable PCM still owns its continuation. Never reclaim it based on playback eligibility. */
    fun hasStoredPcm(id: String): Boolean = exists(id)
    fun unindexedAudioCount(): Int = 0
    fun hasResidualAudioFiles(): Boolean = false
    fun pcm(id: String): FloatArray
    fun discard(clipId: String)
    fun prune(days: Int)
    fun save(vararg clips: JSONObject)
    /** Persist one new analysis together with assigned voices and the conversation changed by attach. */
    fun saveAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?) = commit(listOf(clip), voices)
    fun saveQuietAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?,
        replies: List<QuietClip>, retainSource: Boolean) =
        saveQuietAnalysis(clip, voices, attached, replies, retainSource, null)
    /** Read-only and legacy implementations must never publish a split without moving all its samples. */
    fun saveQuietAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?,
        replies: List<QuietClip>, retainSource: Boolean, next: JSONObject?): Unit = error("Recording split unavailable")
    /** Persist one clip's new transcript and participant labels together under the audio lock. */
    fun savePublication(clip: JSONObject, recordId: String?) = save(clip)
    /** Persists conversations, transcripts and "me" as they are in memory, plus the listed clips and voices. */
    fun commit(clips: Collection<JSONObject> = emptyList(), speakers: Collection<JSONObject> = emptyList())
    fun saveClip(clip: JSONObject)
    fun saveSpeakers(speakers: Collection<JSONObject>)
    fun deleteConversationAudio(conversationId: String, clipIds: Set<String>): DeleteConversationAudioResult
}

/** The file operations used by explicit record deletion, under the runtime audio lock. */
internal interface AudioErasureStore : AudioStore {
    /** A null origin identifies a legacy pending deletion whose physical link was retired early. */
    fun fragmentClips(): Map<String, String?> = emptyMap()
    fun hasUnattributedPcm(): Boolean = unindexedAudioCount() > 0
    /** Files selected by the fallback clock, before removing any shared speech. */
    fun unindexedBetween(from: Long, until: Long, matchRef: (String) -> Boolean): Set<String> = emptySet()
    /** Check the exact committed samples without promoting a backup or replacing a damaged file. */
    fun inspectPcm(id: String): FloatArray = pcm(id)
    fun silenceSamples(id: String, ranges: List<IntRange>): Boolean
    fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean, removeTranscript: (JSONObject) -> Boolean)
    /** Stores that only remove whole clips must never silently discard a partial rewrite. */
    fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean,
        removeTranscript: (JSONObject) -> Boolean, rewritten: List<JSONObject>) {
        check(rewritten.isEmpty())
        erase(clipIds, removeConversation, removeTranscript)
    }
    fun eraseScene(scene: String, clips: Set<String>, removeScene: Boolean, rewritten: List<JSONObject>) =
        erase(clips, { removeScene && it.getString("id") == scene }, { false }, rewritten)
}

internal class EncryptedAudioStore @androidx.annotation.VisibleForTesting constructor(
    private val dir: File,
    private val openKeystoreKey: (File) -> SecretKey,
    private val beforeRemoveClip: (String) -> Unit = {},
    /** False until the one-time local audio upgrade finished: voices are never dropped before "me" is in place. */
    private val voiceSweepAllowed: () -> Boolean = { true },
    /** Whether no segment cut is recorded as unfinished outside this directory (the Vault's journal). */
    private val segmentIdle: () -> Boolean = { true },
    private val openIndex: (File, ByteArray, Boolean) -> AudioIndexDb = { file, key, building ->
        if (building) SqlCipherAudioIndex.open(file, key, rollbackJournal = true) else SqlCipherAudioIndex.shared(file, key)
    },
    private val syncDirectory: (File) -> Unit = ::fsyncDirectory,
    /** Test hook: called at each migration step, so a test can stop there as if power were lost. */
    private val migrationProbe: (String) -> Unit = {},
    private val finishExplicitClear: ((Long?, Set<String>) -> Unit)? = null,
    private val readFragmentClips: () -> Map<String, String?> = { emptyMap() },
    private val withdrawnRecordings: (Set<String>) -> Set<String> = { emptySet() },
) : AudioErasureStore {
    constructor(
        context: Context,
        beforeRemoveClip: (String) -> Unit = {},
        voiceSweepAllowed: () -> Boolean = { true },
        segmentIdle: () -> Boolean = { true },
        finishExplicitClear: ((Long?, Set<String>) -> Unit)? = null,
        readFragmentClips: () -> Map<String, String?> = { emptyMap() },
        withdrawnRecordings: (Set<String>) -> Set<String> = { emptySet() },
    ) : this(File(context.noBackupFilesDir, "audio"), ::openAudioKeystoreKey, beforeRemoveClip, voiceSweepAllowed, segmentIdle,
        finishExplicitClear = finishExplicitClear, readFragmentClips = readFragmentClips, withdrawnRecordings = withdrawnRecordings)

    init { dir.mkdirs() }
    private val keystoreKey: SecretKey by lazy { openKeystoreKey(dir) }
    private val dataKey: SecretKey by lazy {
        val wrapped = File(dir, WRAP)
        // Only the main process opens audio stores (the :qnn process runs inference on PCM it is handed), so
        // an in-process lock is enough to mint exactly one key. Android forbids link() in app data.
        synchronized(KEY_CREATION) {
            if (!wrapped.isFile) {
                // Raw and packed clips use the same wrapped key. Never replace a missing one.
                check(!dbFile.exists() && !hasPendingDailyAudio(dir) && dir.listFiles().orEmpty().none { (it.name.endsWith(".enc") || it.name.endsWith(".bak")) && version(it) in 2..PackedPcm.ARCHIVE }) {
                    "录音密钥不可用，原文件已保留"
                }
                val raw = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }
                val temp = File(dir, "$WRAP.${UUID.randomUUID()}.tmp")
                try {
                    temp.outputStream().use { it.write(sealWith(keystoreKey, 1, WRAP, raw)); it.fd.sync() }
                    check(temp.renameTo(wrapped)) { "录音密钥保存失败" }
                } finally { raw.fill(0); temp.delete() }
            }
        }
        val raw = openWith(keystoreKey, wrapped.readBytes(), 1, WRAP)
        try { SecretKeySpec(raw, "AES") } finally { raw.fill(0) }
    }
    private val indexFile = File(dir, "index.enc")
    private val gapFile = File(dir, "save-gaps.enc")
    // The encrypted head owns the file list until unlink is durable. This empty marker
    // covers the final WAL checkpoint, including clears begun by an older version.
    private val clearMarker = File(dir, "clear.checkpoint")
    val clearPending: Boolean get() = clearMarker.isFile || index.has(CLEAR_FILES)
    // The encrypted head owns the exact selection until the PCM and metadata agree.
    // The empty marker alone can only request a WAL checkpoint.
    private val deleteMarker = File(dir, "delete.checkpoint")
    override var deletingClips = emptySet<String>()
        private set
    val conversationDeletePending get() = deleteMarker.isFile || index.has(DELETE_SCENE)
    // Under the audio lock. A backup can outlive both the deletion and its retry
    // in this process. After a restart the durable plan alone guards new reads.
    internal var audioDeleteRevision = 0L
        private set
    val expiryCleanupPending get() = index.has(EXPIRED_FILES)
    // A failed commit and an unreadable index give no evidence either way. Stop the old
    // input, then resolve its queued writes against the first durable head, before retryClear
    // can remove the proof. A later microphone session has a higher generation.
    private var undecidedClear: Long? = null
    private var discardedThrough = -1L
    val clearOutcomeUnknown get() = undecidedClear != null

    fun resolveClearOutcome() {
        if (clearOutcomeUnknown) index
    }

    fun acceptsCapture(generation: Long): Boolean {
        // A newer input is outside the inventory. Its live journal does not need the DB.
        if (generation <= (undecidedClear ?: -1L)) resolveClearOutcome()
        return generation > discardedThrough
    }
    internal val dailyJournal = DailyAudioJournal(File(dir, PENDING_DAILY),
        { binding, plain -> sealWith(dataKey, 2, binding, plain) },
        { binding, record ->
            if (record.firstOrNull() != 2.toByte()) throw CorruptAudioFile()
            openFile(readKey { dataKey }, record, 2, binding)
        }, correctionsSaved = ::flushGapCorrections, heldDrafts = { deletionBoundaries().keys },
        recordDiscard = { recordBlockedExpiry("$PENDING_DAILY/$it") })

    /** An expired recording without a committed row can outlive its only timestamp.
     * Remember the exact name before discarding the journal that identified it. */
    private fun recordBlockedExpiry(name: String) {
        val head = index
        val previous = head.storedIds(EXPIRED_FILES)
        if (name in previous || name in head.clearFiles()) return
        commitPrepared {
            if (previous.isNotEmpty()) head.removePages(EXPIRED_FILES)
            head.storePages(EXPIRED_FILES, previous + name)
            if (persisted == null) writeHead(head, verify = true) else writeDb { headChanges(head) }
        }
    }

    /** A nearly full phone should still have space for the ordinary PCM and index commit. */
    fun canStageDailyAudio() = dir.usableSpace >= 16L * 1024 * 1024

    /** A failed index commit can leave an unlisted, longer stop-time file beside the checked prefix.
     * Delete them together by recording time, not by the time a delayed worker finally wrote the file. */
    private fun forgetDailyAudio(from: Long, until: Long, expiry: Boolean = false): Boolean {
        var complete = true
        dailyJournal.removeBefore(until, expiry) { id, start, checked ->
            // A valid checkpoint and the maximum daily block duration often decide overlap
            // without opening a potentially torn stop-time file (always for retention).
            fun overlaps(samples: Long) = start + (samples * 1000L / SAMPLE_RATE).coerceAtLeast(1) > from
            if (!overlaps(SAMPLE_RATE.toLong() * AUDIO_CLIP_SECONDS)) return@removeBefore false
            val target = file(id)
            val copies = atomicCopyPaths(target).filter { it.isFile }
            // An earlier failed cut may leave the journal starting before this window.
            // A local deletion still has to preserve checked samples past confirmation.
            if (from != Long.MIN_VALUE && until - start < AUDIO_CLIP_SECONDS * 1000L && clip(id) == null) {
                val skip = samplesThrough(start, until, SAMPLE_RATE * AUDIO_CLIP_SECONDS)
                val stop = if (copies.isEmpty()) null else try {
                    checkedStopSamples(target, copies)
                } catch (_: Exception) {
                    complete = false
                    return@removeBefore false
                }
                try {
                    if (skip < maxOf(checked, stop?.size ?: 0)) {
                        val kept = dailyJournal.keepSuffix(id, skip, stop) { removeUnindexedDailyAudio(id) }
                        if (!kept) complete = false
                        return@removeBefore false
                    }
                } finally { stop?.fill(0) }
            }
            var uncertain = false
            val matches = overlaps(checked.toLong()) || copies.any { copy ->
                try {
                    // A missing or damaged format byte can make a compressed tail look like short raw PCM.
                    // Only an authenticated copy can settle overlap beyond the last checkpoint.
                    check(copy.storedBytes() <= AUDIO_SEAL_BYTES + PackedPcm.MAX_PCM)
                    val bytes = decrypt(target, copy.readBytes(), migrate = false)
                    try { overlaps(bytes.size / 2L) } finally { bytes.fill(0) }
                } catch (_: Exception) {
                    uncertain = true
                    false
                }
            }
            if (matches) {
                if ((expiry || copies.isNotEmpty()) && clip(id) == null) removeUnindexedDailyAudio(id, expiry)
            } else if (uncertain) complete = false
            matches
        }
        return complete
    }

    /** Never use the byte length or an unauthenticated copy to decide what follows confirmation. */
    private fun checkedStopSamples(target: File, copies: List<File>): ShortArray {
        var longest = ShortArray(0)
        try {
            for (copy in copies) {
                check(copy.storedBytes() <= AUDIO_SEAL_BYTES + PackedPcm.MAX_PCM)
                val bytes = decrypt(target, copy.readBytes(), migrate = false)
                try {
                    val pcm = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                    check(bytes.size % 2 == 0 && pcm.limit() in 1..SAMPLE_RATE * AUDIO_CLIP_SECONDS)
                    check((0 until minOf(longest.size, pcm.limit())).all { pcm[it] == longest[it] })
                    if (pcm.limit() > longest.size) {
                        longest.fill(0)
                        longest = ShortArray(pcm.limit()).also { pcm.get(it) }
                    }
                } finally { bytes.fill(0) }
            }
            return longest
        } catch (failure: Throwable) {
            longest.fill(0)
            throw failure
        }
    }

    private fun removeUnindexedDailyAudio(id: String, expiry: Boolean = false) {
        val target = file(id)
        try {
            removeAtomic(target)
        } catch (failure: AudioUnlinkFailure) {
            if (!expiry) throw failure
            recordBlockedExpiry(target.name)
        }
        unindexedPcm.remove(id)
    }
    /** Gap timestamps are not identities (the clock can move backwards). Match only
     * encrypted copies present at confirmation, before AtomicFile can promote a backup. */
    private fun removeClearedGaps(head: JSONObject) {
        val retired = head.optJSONArray(CLEAR_GAPS) ?: return
        val digests = (0 until retired.length()).map { retired.getString(it) }
        for (copy in atomicCopyPaths(gapFile)) {
            if (copy.isFile && copy.cutDigest() in digests) check(copy.delete()) { "Recording gap cleanup failed" }
        }
    }

    val saveGaps: AudioSaveGaps = AudioSaveGaps(
        read = {
            val backup = File(dir, "save-gaps.enc.bak")
            if (gapFile.isFile || backup.isFile) removeClearedGaps(index)
            if (Files.notExists(gapFile.toPath()) && Files.notExists(backup.toPath())) null
            else read(gapFile).decodeToString()
        },
        write = { text ->
            check(!clearOutcomeUnknown)
            if (text == null) removeAtomic(gapFile) else write(gapFile, text.encodeToByteArray())
        },
    )
    private fun flushGapCorrections(): Boolean {
        saveGaps.flush()
        return saveGaps.persisted
    }
    private val dbFile = File(dir, AUDIO_INDEX_DB)
    private val cutGate = SegmentGate.forDirectory(dir)
    private val quietFiles = QuietClipFiles(dir, ::sealFile, syncDirectory)
    private val indexLoadLock = cutGate
    private var cutEpoch = cutGate.epoch
    // Opening is short and separate from the index load, so the first screen can query while the worker loads.
    private val dbOpenLock = Any()
    @Volatile private var indexDb: AudioIndexDb? = null

    private fun db(): AudioIndexDb = indexDb ?: synchronized(dbOpenLock) {
        indexDb ?: openIndex(dbFile, indexKey(), false).also { indexDb = it }
    }

    private fun indexKey(): ByteArray {
        val raw = dataKey.encoded
        try { return audioIndexKey(raw) } finally { raw.fill(0) }
    }

    private fun checkReadable(id: String? = null) {
        check(!cutGate.unknown && id !in cutGate.ids) { "Audio replacement pending" }
        if (cutEpoch != cutGate.epoch) synchronized(indexLoadLock) {
            forgetIndex()
            cutEpoch = cutGate.epoch
        }
    }

    internal fun <T> segmentExclusive(action: () -> T): T = synchronized(indexLoadLock) { action() }

    internal fun segmentFence(ids: List<String>, blocked: Boolean) {
        if (blocked) ids.forEach(dailyJournal::remove)
        cutGate.fence(if (blocked) ids.toSet() else emptySet())
        if (blocked) ids.forEach(beforeRemoveClip)
        forgetIndex()
    }

    private fun forgetIndex() {
        loaded = null
        preparedIndex = null
        persisted = null
        unindexedPcmScanned = false
    }

    /**
     * What the database holds of the in-memory head, so a commit writes only what changed: transcript IDs, each
     * conversation's JSON and each other head entry. Null while the head came from the legacy files.
     */
    private class Persisted(
        val transcripts: HashSet<String>, val conversations: HashMap<String, String>, val state: HashMap<String, String>,
    )
    private class Prepared(val head: JSONObject, val loadMs: Long, val persisted: Persisted?)

    @Volatile private var loaded: JSONObject? = null
    // Speaker file probes run outside the writer lock. Publish one immutable snapshot.
    @Volatile private var playbackOnlyIds = emptyMap<String, Boolean>()
    @Volatile private var persisted: Persisted? = null
    // The start dialog runs on main. Never promise a durable exception on a legacy file layout.
    internal val retentionIndexReady get() = persisted != null
    private var preparedIndex: Prepared? = null
    private val unreadableClipIds = mutableSetOf<String>()
    /**
     * PCM no index entry refers to, as of the last directory scan ([scanUnindexedPcm]). Never deleted for that
     * alone: only the retention period (by file time), a period cleanup or "clear all" remove it (2026-12-14).
     */
    private val unindexedPcm = mutableSetOf<String>()
    private var unindexedPcmScanned = false
    /**
     * In memory the index keeps every clip under "clips", every voice under "speakers", and transcripts,
     * conversations and "me" beside them. A save writes only the listed clips and voices plus what changed.
     */
    private val index: JSONObject get() {
        checkReadable()
        loaded?.let { return it }
        val prepared = synchronized(indexLoadLock) {
            val prepared = preparedIndex ?: readIndex()
            deletingClips = prepared.head.storedIds(DELETE_CLIPS)
            playbackOnlyIds = prepared.head.getJSONArray("clips").objects().filter { it.playbackOnly() }
                .associate { it.audioClipId() to (it.keptGroup() != null) }
            loaded = prepared.head
            persisted = prepared.persisted
            preparedIndex = null
            prepared
        }
        val head = prepared.head
        undecidedClear?.let { generation ->
            if (head.has(CLEAR_FILES)) {
                discardedThrough = generation
                saveGaps.clearedByIndex()
            }
            undecidedClear = null
        }
        val voices = head.getJSONArray("speakers").length()
        val dropped = dropUnusedSpeakers()
        loadStats = "voices=$voices loadMs=${prepared.loadMs} dropped=$dropped " +
            if (prepared.persisted != null) "index=db" else "index=files"
        Log.i("TacitAudio", "Audio index loaded: clips=${head.getJSONArray("clips").length()} $loadStats")
        return head
    }

    /** Read the cold index before taking the runtime lock. The first locked user adopts the index. */
    fun preloadIndex() {
        if (loaded != null) return
        synchronized(indexLoadLock) {
            if (loaded == null && preparedIndex == null) preparedIndex = readIndex()
        }
    }

    /**
     * Which records belong to which conversation, without the runtime or index lock: from the database's narrow
     * transcript index, or before migration from index.enc alone. Decrypting every legacy clip file took ~6 s on a
     * phone with 60 days kept (2026-12-14), and the first screen needs no clip metadata. Null once the full index is
     * in memory, while a segment cut is unresolved, or when the source cannot answer (old layout, unreadable).
     */
    fun transcriptsBeforeIndex(): List<JSONObject>? {
        if (loaded != null || cutGate.unknown) return null
        if (dbFile.exists()) {
            val hidden = cutGate.ids
            return try {
                db().heads().filterNot { it.clipId in hidden }.map(TranscriptHead::json)
            } catch (_: Exception) { null }
        }
        if (!indexFile.exists() && !File(dir, "index.enc.bak").exists()) return emptyList()
        val head = try {
            val plain = read(indexFile)
            try { JSONObject(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
        } catch (_: Exception) { return null }
        if (head.has("clips") || head.has("speakers")) return null
        val hidden = cutGate.ids
        return head.optJSONArray("transcripts")?.objects().orEmpty().filterNot { it.optString("clipId") in hidden }
    }

    private fun readIndex(): Prepared {
        checkReadable()
        val started = System.nanoTime()
        val (head, persisted) = load()
        return Prepared(head, (System.nanoTime() - started) / 1_000_000, persisted)
    }

    /** An unreadable directory fails the load: taken as empty it would start a new index over the old files. */
    private fun listNames(): Array<String> = checkNotNull(dir.list()) { "录音目录无法读取" }

    private fun legacyFilesPresent(): Boolean = indexFile.exists() || File(dir, "index.enc.bak").exists() ||
        // Not voice files: one the migration could not read stays behind and must not look like the old layout.
        listNames().any { name -> name.endsWith(META) || name.endsWith("$META.bak") }

    /** The database once it exists or nothing older needs moving; otherwise the legacy files, migrated if allowed. */
    private fun load(): Pair<JSONObject, Persisted?> {
        // A lost database starts empty; PCM left beside it is unindexed and follows the retention period.
        if (dbFile.exists() || !legacyFilesPresent()) return loadDb()
        val began = System.nanoTime()
        val head = loadLegacy()
        if (!migrationAllowed() || migrationBackedOff()) return head to null
        val writeStarted = System.nanoTime()
        val built = try {
            buildMigration(head)
        } catch (error: AudioIndexMigrationStopped) {
            throw error
        } catch (error: Exception) {
            // Nothing was renamed: the legacy files stay the only truth and a later load tries again.
            Log.w("TacitAudio", "Audio index migration failed: ${error.javaClass.simpleName}")
            runCatching { deleteDatabaseFiles(File(dir, AUDIO_INDEX_MIGRATING)) }
            runCatching { recordMigrationFailure() }
            return head to null
        }
        // From the rename on the database is the only truth: a later failure fails this load (the next one reads
        // the database) and never falls back to, or writes, the legacy files.
        if (!built.renameTo(dbFile)) {
            Log.w("TacitAudio", "Audio index migration not renamed; staying on the legacy files")
            runCatching { deleteDatabaseFiles(built) }
            runCatching { recordMigrationFailure() }
            return head to null
        }
        try { syncDirectory(dir) } catch (error: Exception) {
            // Legacy cleanup syncs again first and waits for a later load if that fails too.
            Log.w("TacitAudio", "Audio index rename not yet synced: ${error.javaClass.simpleName}")
        }
        migrationProbe("after rename")
        failuresFile.delete()
        val result = loadDb()
        Log.i("TacitAudio", "Audio index migrated: clips=${head.getJSONArray("clips").length()} " +
            "transcripts=${head.optJSONArray("transcripts")?.length() ?: 0} " +
            "voices=${head.getJSONArray("speakers").length()} writeMs=${(System.nanoTime() - writeStarted) / 1_000_000} " +
            "verifyMs=$lastVerifyMs totalMs=${(System.nanoTime() - began) / 1_000_000} (legacy read included)")
        return result
    }

    private val failuresFile = File(dir, MIGRATION_FAILURES)
    private var lastVerifyMs = 0L

    /**
     * After [MIGRATION_ATTEMPTS] failures of this app version in a row, retry once a day instead of on every start:
     * each attempt decrypts every legacy file again. The legacy files keep working meanwhile.
     */
    private fun migrationBackedOff(): Boolean {
        val record = runCatching { JSONObject(failuresFile.readText()) }.getOrNull() ?: return false
        val skip = record.optInt("version") == BuildConfig.VERSION_CODE &&
            record.optInt("failures") >= MIGRATION_ATTEMPTS && record.optLong("day") == LocalDate.now().toEpochDay()
        if (skip) Log.w("TacitAudio", "Audio index migration paused for today after ${record.optInt("failures")} failures")
        return skip
    }

    private fun recordMigrationFailure() {
        val record = runCatching { JSONObject(failuresFile.readText()) }.getOrNull()
        val failures = if (record?.optInt("version") == BuildConfig.VERSION_CODE) record.optInt("failures") + 1 else 1
        // Counts and a date only; nothing from the recordings.
        failuresFile.writeText(JSONObject().put("version", BuildConfig.VERSION_CODE).put("failures", failures)
            .put("day", LocalDate.now().toEpochDay()).toString())
    }

    /** Never while a segment cut is unfinished: its staged files and digests refer to the legacy layout. */
    private fun migrationAllowed(): Boolean = !cutGate.unknown && cutGate.ids.isEmpty() &&
        !File(dir, "segment-pending").exists() && !File(dir, "segment-ready").exists() && segmentIdle()

    /**
     * Copies the loaded legacy head into a new database next to the old files and checks it; [load] then renames it
     * into place. Until the rename the old files are the only truth, and an interrupted build is discarded and
     * started again. Old per-line voiceprints are not copied (docs/rules/audio.md, 2026-12-14). After the rename
     * [loadDb] deletes the old files; a marker in the database repeats that if power is lost first.
     */
    private fun buildMigration(head: JSONObject): File {
        val building = File(dir, AUDIO_INDEX_MIGRATING)
        deleteDatabaseFiles(building)
        val clips = unique("clips", head.getJSONArray("clips").objects()) { it.audioClipId() }
        clips.forEach(::dropLineVoiceprints)
        val speakers = unique("voices", head.getJSONArray("speakers").objects()) { it.getString("id") }
        val transcripts = unique("transcripts", head.optJSONArray("transcripts")?.objects().orEmpty()) { it.getString("recordId") }
        val conversations = unique("conversations", head.optJSONArray("conversations")?.objects().orEmpty()) { it.getString("id") }
        val state = stateEntries(head) + (LEGACY_FILES to "\"pending\"")
        val expected = rowsDigest(clips.map { ClipRow(it) }, speakers.map { SpeakerRow(it) },
            transcripts.map { TranscriptRow(it) }, conversations.map { ConversationRow(it.getString("id"), it.toString()) }, state)
        val key = indexKey()
        try {
            openIndex(building, key, true).use { db ->
                val batches = clips.chunked(MIGRATION_BATCH)
                batches.forEachIndexed { n, batch ->
                    db.write(AudioIndexChange().apply { batch.forEach { clip(ClipRow(it)) } })
                    migrationProbe("clips ${n + 1}/${batches.size}")
                }
                for (batch in transcripts.chunked(MIGRATION_BATCH)) {
                    db.write(AudioIndexChange().apply { batch.forEach { transcript(TranscriptRow(it)) } })
                }
                db.write(AudioIndexChange().apply {
                    speakers.forEach { speaker(SpeakerRow(it)) }
                    conversations.forEach { conversation(ConversationRow(it.getString("id"), it.toString())) }
                    this.state.putAll(state)
                })
            }
            // A separate connection reads back what reached the file: counts, structure, then every row's content.
            val verifyStarted = System.nanoTime()
            openIndex(building, key, true).use { db ->
                check(db.counts() == mapOf("clips" to clips.size, "speakers" to speakers.size,
                    "transcripts" to transcripts.size, "conversations" to conversations.size, "state" to state.size)) {
                    "录音索引迁移条数不符"
                }
                db.integrityCheck()
                val rows = db.read()
                check(rowsDigest(rows.clips, rows.speakers, rows.transcripts, rows.conversations, rows.state) == expected) {
                    "录音索引迁移内容不符"
                }
            }
            lastVerifyMs = (System.nanoTime() - verifyStarted) / 1_000_000
        } finally { key.fill(0) }
        migrationProbe("before rename")
        return building
    }

    /**
     * The legacy head may repeat an ID (a transcript published twice); the database keys rows by ID. The last entry
     * is the latest write and wins, in its own position, so the counts and digests compare like with like.
     */
    private fun unique(kind: String, items: List<JSONObject>, id: (JSONObject) -> String): List<JSONObject> {
        val kept = items.asReversed().distinctBy(id).asReversed()
        if (kept.size != items.size) Log.w("TacitAudio", "Audio index migration: dropped ${items.size - kept.size} duplicate $kind")
        return kept
    }

    /** One digest per table over every column, rows sorted by key, so read order cannot matter. */
    private fun rowsDigest(clips: List<ClipRow>, speakers: List<SpeakerRow>, transcripts: List<TranscriptRow>,
        conversations: List<ConversationRow>, state: Map<String, String>): Map<String, String> {
        fun digest(lines: List<Pair<String, List<Any>>>): String {
            val sha = java.security.MessageDigest.getInstance("SHA-256")
            for ((_, columns) in lines.sortedBy { it.first }) {
                for (column in columns) {
                    val bytes = column.toString().toByteArray(Charsets.UTF_8)
                    sha.update(java.nio.ByteBuffer.allocate(4).putInt(bytes.size).array())
                    sha.update(bytes)
                }
            }
            return java.util.Base64.getEncoder().encodeToString(sha.digest())
        }
        return mapOf(
            "clips" to digest(clips.map { it.id to listOf(it.id, it.start, it.conversation, it.json) }),
            "speakers" to digest(speakers.map { it.id to listOf(it.id, it.order, it.json) }),
            "transcripts" to digest(transcripts.map { it.recordId to listOf(it.recordId, it.clipId, it.conversationId, it.start, it.end, it.json) }),
            "conversations" to digest(conversations.map { it.id to listOf(it.id, it.json) }),
            "state" to digest(state.map { (k, v) -> k to listOf(k, v) }),
        )
    }

    private fun dropLineVoiceprints(clip: JSONObject) {
        clip.optJSONArray("utterances")?.let { rows -> for (i in 0 until rows.length()) rows.optJSONObject(i)?.remove("vector") }
    }

    /** Head entries kept in the state table. Names starting with "_" are the store's own bookkeeping. */
    private fun stateEntries(head: JSONObject): Map<String, String> = head.keys().asSequence()
        .filter { it !in INDEX_ARRAYS }.associateWith { JSONObject().put("v", head.get(it)).toString() }

    private fun deleteDatabaseFiles(file: File) {
        for (suffix in listOf("", "-journal", "-wal", "-shm")) {
            val target = File(file.path + suffix)
            if (target.exists()) check(target.delete()) { "Audio cleanup failed" }
        }
    }

    /**
     * One query per table. Unlike the legacy load, clips are not checked against their PCM here and orphan PCM is
     * not swept: [reconcileFiles] does both later, off the first screen's path.
     */
    private fun loadDb(): Pair<JSONObject, Persisted> {
        val db = db()
        val rows = db.read()
        val transfer = rows.state[QuietClipFiles.RECEIPT]
        quietFiles.finish(transfer)
        if (transfer != null) db.write(AudioIndexChange().apply { state[QuietClipFiles.RECEIPT] = null })
        val stored = rows.clips.mapTo(HashSet()) { it.id }
        legacyCleaned = !rows.state.containsKey(LEGACY_FILES)
        if (!legacyCleaned) try {
            finishLegacyCleanup(db)
        } catch (error: Exception) {
            // The marker stays; every removal and segment cut retries it first (and fails without it).
            Log.w("TacitAudio", "Legacy audio index cleanup postponed: ${error.javaClass.simpleName}")
        }
        val hidden = cutGate.ids
        unreadableClipIds.clear()
        // Only metadata the migration could not read remains as files; keep the legacy retention rules for it.
        listNames().asSequence().map { it.removeSuffix(".bak") }.filter { it.endsWith(META) }
            .map { it.removeSuffix(META) }.filterTo(unreadableClipIds) { it !in stored && it !in hidden }
        val now = System.currentTimeMillis()
        val clips = rows.clips.filter { it.id !in hidden }.map { row ->
            JSONObject(row.json).also { it.recoverAudioTiming(now) }
        }
        val transcripts = rows.transcripts.filter { it.clipId !in hidden }
        val head = JSONObject()
        val state = HashMap<String, String>()
        for ((name, json) in rows.state) {
            if (name.startsWith("_")) continue
            val value = JSONObject(json)
            head.put(name, value.get("v"))
            state[name] = value.toString()
        }
        val conversations = rows.conversations.map { JSONObject(it.json) }
        head.put("clips", JSONArray(clips))
            .put("speakers", JSONArray(rows.speakers.map { JSONObject(it.json) }))
            .put("transcripts", JSONArray(transcripts.map { JSONObject(it.json) }))
            .put("conversations", JSONArray(conversations))
        val persisted = Persisted(transcripts.mapTo(HashSet()) { it.recordId },
            conversations.associateTo(HashMap()) { it.getString("id") to it.toString() }, state)
        return head to persisted
    }

    /** False while the migrated database still marks legacy files for deletion; see [finishLegacyCleanup]. */
    @Volatile private var legacyCleaned = false

    /**
     * Deletes the legacy files a migration left (power lost, or a failed cleanup) before anything removes a row
     * or a segment cut uses the database: the old files still hold that text, and once its row is gone the
     * leftover file would pass for unreadable metadata. Throws, marker kept, while that is not possible.
     */
    private fun finishLegacyCleanup(db: AudioIndexDb = db()) = synchronized(indexLoadLock) {
        if (legacyCleaned) return@synchronized
        if (db.state(LEGACY_FILES) != null) {
            val rows = db.read()
            removeLegacyFiles(rows.clips.mapTo(HashSet()) { it.id }, rows.speakers.mapTo(HashSet()) { it.id })
            db.write(AudioIndexChange().apply { state[LEGACY_FILES] = null })
            unreadableClipIds.removeAll { !File(dir, "$it$META").exists() && !File(dir, "$it$META.bak").exists() }
        }
        legacyCleaned = true
    }

    /**
     * After the rename: the head plus each clip and voice file whose row the database now holds. Files the
     * migration could not read stay. The rename is synced first, so no deletion can outlive a lost rename.
     */
    private fun removeLegacyFiles(clips: Set<String>, speakers: Set<String>) {
        syncDirectory(dir)
        for (name in listNames()) {
            val base = name.removeSuffix(".bak").removeSuffix(".new")
            val remove = base == "index.enc" || base.endsWith(SPEAKER) && base.removeSuffix(SPEAKER) in speakers ||
                base.endsWith(META) && base.removeSuffix(META) in clips
            if (remove) File(dir, name).let { if (it.exists()) check(it.delete()) { "Audio cleanup failed" } }
        }
        syncDirectory(dir)
    }

    /** Debug numbers for the last index load: voices read, time spent decrypting, voices then deleted. */
    @Volatile var loadStats: String? = null
        private set
    private var voicesSweptAt = 0L
    private fun loadLegacy(): JSONObject {
        val head = if (indexFile.exists() || File(dir, "index.enc.bak").exists()) {
            val plain = read(indexFile, migrate = true)
            try { JSONObject(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
        } else JSONObject()
        // Older layouts kept clips and voices inside index.enc. Item files are written before the head,
        // so a crash in between replays the migration.
        if (cutGate.ids.isNotEmpty()) {
            val visible = head.optJSONArray("transcripts")?.objects().orEmpty()
                .filterNot { it.getString("clipId") in cutGate.ids }
            head.put("transcripts", JSONArray(visible))
        }
        val legacyClips = head.optJSONArray("clips")
        val legacySpeakers = head.optJSONArray("speakers")?.objects()
        if (legacyClips != null) for (n in 0 until legacyClips.length()) {
            val clip = legacyClips.optJSONObject(n)
            val id = clip?.optString("id").orEmpty()
            if (clip == null || !clipIdPattern.matches(id)) {
                Log.w("TacitAudio", "Unreadable legacy audio metadata at item $n")
                continue
            }
            if (id in cutGate.ids || !hasStoredPcm(id)) continue
            // Keep even invalid clip metadata identifiable by file ID. Item loading will report and skip it.
            try { compactClip(clip) } catch (_: JSONException) { } catch (_: IllegalArgumentException) { }
            writeItem(META, clip)
        }
        legacySpeakers?.forEachIndexed { n, it -> compactVector(it); if (!it.has("order")) it.put("order", n); writeItem(SPEAKER, it) }
        if (legacyClips != null || legacySpeakers != null) writeHead(head)
        unreadableClipIds.clear()
        // The legacy layout enumerates item files on each restart. Never import a voice or
        // recording whose removal already committed in the head, even during migration.
        val clearing = head.clearFiles() + head.storedIds(EXPIRED_FILES)
        val shared = deletionBoundaries(head).keys
        val clips = items(META, clearing) { unreadableClipIds += it }.filter { clip ->
            val id = clip.audioClipId()
            if (id in cutGate.ids) return@filter false
            (id in shared || hasStoredPcm(id)).also { if (!it) removeMeta(id) }
        }.sortedBy { it.getLong("start") }
        // Restore in memory only. The next ordinary metadata save will persist the new interval.
        val now = System.currentTimeMillis()
        clips.forEach { it.recoverAudioTiming(now) }
        scanUnindexedPcm(clips.mapTo(HashSet()) { it.getString("id") })
        val speakers = items(SPEAKER, clearing).sortedWith(compareBy({ it.optLong("order") }, { it.getString("id") }))
        return head.put("clips", JSONArray(clips)).put("speakers", JSONArray(speakers))
    }
    private fun items(suffix: String, clearing: Set<String>, onCorrupt: (String) -> Unit = {}): List<JSONObject> =
        readAudioItems(checkNotNull(dir.listFiles()).filterNot {
            it.name.substringBefore('.') in cutGate.ids || it.name.audioBaseName() in clearing
        }.toTypedArray(), suffix, { read(it, migrate = true) }) { id, error ->
            onCorrupt(id)
            logCorruptAudioItem(id, error)
        }
    /** Persists the head plus the listed clips. Clips that did not change are never rewritten. */
    override fun save(vararg clips: JSONObject) = commit(clips.toList())
    override fun commit(clips: Collection<JSONObject>, speakers: Collection<JSONObject>) {
        val head = index
        if (persisted == null) {
            writeHead(head)
            clips.forEach { writeItem(META, it) }
            saveSpeakers(speakers)
            return
        }
        writeDb {
            clips.forEach { clip(clipRow(it)) }
            speakers.forEach { speaker(SpeakerRow(it)) }
            headChanges(head)
        }
    }
    override fun saveAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?) = commitPrepared(clip) {
        val head = index
        val known = persisted ?: return@commitPrepared commit(listOf(clip), voices)
        val id = attached?.getString("id")
        val rooms = head.optJSONArray("conversations")
        val added = id != null && id !in known.conversations
        // A legacy or partially saved head still needs reconciliation. Ordinary first-pass
        // analysis only updates this conversation or appends one at the end, never a transcript.
        if ((head.optJSONArray("transcripts")?.length() ?: 0) != known.transcripts.size ||
            (rooms?.length() ?: 0) != known.conversations.size + (if (added) 1 else 0) ||
            (added && rooms?.optJSONObject(known.conversations.size) !== attached) ||
            (id != null && id != clip.optString("conversation"))) {
            return@commitPrepared commit(listOf(clip), voices)
        }
        writeDb {
            clip(clipRow(clip))
            voices.forEach { speaker(SpeakerRow(it)) }
            if (id != null) {
                val json = attached.toString()
                if (known.conversations[id] != json) conversation(ConversationRow(id, json))
            }
        }
    }
    /** Split out the exact encrypted samples, never a second, independently deletable copy of the source. */
    override fun saveQuietAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?,
        replies: List<QuietClip>, retainSource: Boolean, next: JSONObject?) = commitPrepared(clip) {
        val head = index
        val id = clip.audioClipId()
        check(persisted != null && replies.isNotEmpty() && clip.reviewQuietReplies() && exists(id))
        // Never rewrite a previously analysed or published source, even after a stale in-memory retry.
        val nextId = next?.audioClipId()
        val committed = db().clips(listOfNotNull(id, nextId))
        val original = JSONObject(checkNotNull(committed[id]).json)
        check(original.reviewQuietReplies() && !original.getBoolean("analyzed") &&
            original.getJSONArray("utterances").length() == 0 && original.getInt("samples") == clip.getInt("samples"))
        check(retainSource || voices.isEmpty() && attached == null && clip.getJSONArray("utterances").length() == 0)
        val moved = replies.last().range.last + 1 - clip.getInt("samples")
        if (next != null) {
            val right = JSONObject(checkNotNull(committed[nextId]).json)
            check(exists(next.audioClipId()) && original.canShareQuietBoundary(right) &&
                right.getInt("samples") == next.getInt("samples") &&
                moved in 1..minOf(QUIET_LOOKAHEAD, right.getInt("samples")))
            check(transcripts().none { it.getString("clipId") == id || it.getString("clipId") == nextId })
        } else check(moved <= 0)
        val bytes = readPcm(id)
        var tail: ByteArray? = null
        val receipt = try {
            check(bytes.size == clip.getInt("samples") * 2)
            if (next != null) {
                tail = readPcm(next.audioClipId())
                check(tail.size == next.getInt("samples") * 2)
            }
            quietFiles.stage(id, bytes, replies, retainSource, nextId, tail)
        } finally {
            bytes.fill(0)
            tail?.fill(0)
        }
        // Retire checked drafts only after both originals were readable and staging succeeded.
        dailyJournal.remove(id)
        nextId?.let(dailyJournal::remove)
        // Invalidate a backup that snapshotted the unsplit source before this commit.
        audioDeleteRevision++
        writeDb {
            if (retainSource) clip(clipRow(clip)) else removedClips += id
            if (next != null) clip(clipRow(next.put(QUIET_PREFIX, moved)))
            voices.forEach { speaker(SpeakerRow(it)) }
            if (attached != null) conversation(ConversationRow(attached.getString("id"), attached.toString()))
            for (reply in replies) {
                clip(clipRow(reply.clip))
                conversation(ConversationRow(reply.conversation.getString("id"), reply.conversation.toString()))
            }
            state[QuietClipFiles.RECEIPT] = receipt
        }
        quietFiles.finish(receipt)
        writeDb { state[QuietClipFiles.RECEIPT] = null }
        if (!retainSource) head.put("clips", JSONArray(clips().filterNot { it.audioClipId() == id }))
        for (reply in replies) {
            head.getJSONArray("clips").put(reply.clip)
            addConversation(reply.conversation)
        }
    }

    override fun savePublication(clip: JSONObject, recordId: String?) = commitPrepared {
        if (recordId == null) save(clip) else appendPublication(clip, recordId)
    }

    private inline fun commitPrepared(analyzed: JSONObject? = null, write: () -> Unit) {
        try {
            write()
            if (analyzed?.playbackOnly() == true) {
                playbackOnlyIds = playbackOnlyIds + (analyzed.audioClipId() to (analyzed.keptGroup() != null))
                audioDeleteRevision++
            }
        } catch (error: Exception) {
            // A write can fail before or after commit. Let the next reader use the durable version.
            synchronized(indexLoadLock) { forgetIndex() }
            throw error
        }
    }

    private fun appendPublication(clip: JSONObject, recordId: String) {
        val head = index
        val known = persisted ?: return save(clip)
        val rows = head.optJSONArray("transcripts") ?: return save(clip)
        val conversationId = clip.getString("conversation")
        // Only an ordinary append changes exactly these three rows. A duplicate, an earlier
        // incomplete save or a legacy store still goes through full head reconciliation.
        if (rows.length() != known.transcripts.size + 1 || recordId in known.transcripts ||
            head.optJSONArray("conversations")?.length() != known.conversations.size ||
            conversationId !in known.conversations) return save(clip)
        val row = rows.getJSONObject(rows.length() - 1)
        if (row.getString("recordId") != recordId || row.getString("clipId") != clip.audioClipId() ||
            row.getString("conversationId") != conversationId) return save(clip)
        val conversation = conversation(conversationId) ?: return save(clip)
        writeDb {
            clip(clipRow(clip))
            transcript(TranscriptRow(row))
            val json = conversation.toString()
            if (known.conversations[conversationId] != json) conversation(ConversationRow(conversationId, json))
        }
    }

    override fun saveClip(clip: JSONObject) {
        index
        if (persisted == null) writeItem(META, clip) else writeDb { clip(clipRow(clip)) }
    }
    override fun saveSpeakers(speakers: Collection<JSONObject>) {
        if (speakers.isEmpty()) return
        index
        if (persisted == null) speakers.forEach { writeItem(SPEAKER, it) }
        else writeDb { speakers.forEach { speaker(SpeakerRow(it)) } }
    }

    private fun clipRow(clip: JSONObject): ClipRow {
        checkReadable(clip.audioClipId())
        return ClipRow(clip)
    }

    /** One transaction; the record of what is persisted only moves once it committed. */
    private fun writeDb(build: AudioIndexChange.() -> Unit) {
        val known = checkNotNull(persisted)
        val change = AudioIndexChange().apply(build)
        if (change.isEmpty) return
        if (change.removes) finishLegacyCleanup()
        db().write(change)
        if (change.clearClips) playbackOnlyIds = emptyMap()
        else if (playbackOnlyIds.isNotEmpty() && change.removedClips.isNotEmpty()) {
            playbackOnlyIds = playbackOnlyIds - change.removedClips
        }
        known.transcripts.removeAll(change.removedTranscripts)
        known.transcripts.addAll(change.transcripts.keys)
        change.removedConversations.forEach(known.conversations::remove)
        change.conversations.values.forEach { known.conversations[it.id] = it.json }
        for ((name, json) in change.state) if (json == null) known.state.remove(name) else known.state[name] = json
    }

    /** Transcripts added or removed, conversations whose JSON changed, and other head entries, against [persisted]. */
    private fun AudioIndexChange.headChanges(head: JSONObject) {
        val known = checkNotNull(persisted)
        val present = HashSet<String>()
        for (row in head.optJSONArray("transcripts")?.objects().orEmpty()) {
            val id = row.getString("recordId")
            present += id
            if (id !in known.transcripts) {
                check(row.getString("clipId") !in cutGate.ids)
                transcript(TranscriptRow(row))
            }
        }
        (known.transcripts - present).forEach { removedTranscripts += it }
        val conversationIds = HashSet<String>()
        for (conversation in head.optJSONArray("conversations")?.objects().orEmpty()) {
            val id = conversation.getString("id")
            conversationIds += id
            val json = conversation.toString()
            if (known.conversations[id] != json) conversation(ConversationRow(id, json))
        }
        (known.conversations.keys - conversationIds).forEach { removedConversations += it }
        val entries = stateEntries(head)
        for ((name, json) in entries) if (known.state[name] != json) state[name] = json
        (known.state.keys - entries.keys).forEach { state[it] = null }
    }
    private fun writeHead(source: JSONObject, verify: Boolean = false) {
        val names = source.keys().asSequence().filter { it != "clips" && it != "speakers" }.toList().toTypedArray()
        val head = JSONObject(source, names)
        if (cutGate.ids.isNotEmpty()) {
            val hidden = segmentFiles().json(indexFile).getJSONArray("transcripts").objects()
                .filter { it.getString("clipId") in cutGate.ids }
            val visible = head.optJSONArray("transcripts")?.objects().orEmpty()
            check(visible.none { it.getString("clipId") in cutGate.ids })
            head.put("transcripts", JSONArray(visible + hidden))
        }
        val plain = head.toString().toByteArray(Charsets.UTF_8)
        try { write(indexFile, plain, verify) } finally { plain.fill(0) }
    }
    private fun writeItem(suffix: String, item: JSONObject, verify: Boolean = false) {
        checkReadable(item.getString("id"))
        val plain = item.toString().toByteArray(Charsets.UTF_8)
        try { write(itemFile(item.getString("id"), suffix), plain, verify) } finally { plain.fill(0) }
    }
    private fun compactClip(clip: JSONObject) = clip.optJSONArray("utterances")?.objects()?.forEach(::compactVector)
    private fun compactVector(row: JSONObject) { row.vectorOrNull("vector")?.let { row.putVector("vector", it) } }
    override fun clips(): List<JSONObject> = index.getJSONArray("clips").objects()
    override fun speakers(): List<JSONObject> = index.getJSONArray("speakers").objects()
    override fun addSpeaker(speaker: JSONObject) { index.getJSONArray("speakers").put(speaker) }
    override fun transcripts(): List<JSONObject> = index.optJSONArray("transcripts")?.objects().orEmpty()
    override fun indexedTranscriptIds(): Set<String>? {
        // Only appends can be awaiting a commit. Legacy files and unsaved appends need the live rows.
        val count = index.optJSONArray("transcripts")?.length() ?: 0
        return persisted?.transcripts?.takeIf { it.size == count }
    }
    override fun addTranscript(row: JSONObject) { index.array("transcripts").put(row) }
    override fun conversations(): List<JSONObject> = index.optJSONArray("conversations")?.objects().orEmpty()
    override fun addConversation(conversation: JSONObject) { index.array("conversations").put(conversation) }
    override fun localVoiceState(): JSONObject? = index.optJSONObject(LOCAL_VOICE)
    override fun setLocalVoiceState(state: JSONObject?) {
        if (state == null) index.remove(LOCAL_VOICE) else index.put(LOCAL_VOICE, state)
    }
    private fun JSONObject.array(name: String) = optJSONArray(name) ?: JSONArray().also { put(name, it) }
    fun add(samples: ShortArray, start: Long, operationScope: String? = null,
        captureRun: String? = null, captureElapsed: Long? = null, id: String = UUID.randomUUID().toString(),
        initialStage: AudioStage? = null, firstFrame: Long? = null, call: CallRun? = null,
        dailySession: String? = null, captureStamp: String? = null, reviewQuietReplies: Boolean = true,
        keepInterview: Boolean = false): String {
        require(samples.isNotEmpty() && samples.size <= SAMPLE_RATE * AUDIO_CLIP_SECONDS)
        require(call == null || call.id == captureRun)
        // Load first: the load-time orphan scan must never see this PCM before its metadata exists.
        val clips = index.getJSONArray("clips")
        checkReadable(id)
        check(!hasStoredPcm(id)) { "Audio clip already exists" }
        if (dailySession != null && firstFrame != null && call == null) {
            dailyJournal.prepareStop(id, firstFrame, samples)
        }
        writePcm(id, samples)
        return indexPcm(clips, id, samples.size, start, operationScope, captureRun, captureElapsed,
            initialStage, firstFrame, call, dailySession, captureStamp, reviewQuietReplies = reviewQuietReplies,
            keepInterview = keepInterview)
    }

    private fun writePcm(id: String, samples: ShortArray, length: Int = samples.size) {
        check(samples.size in 1..length && length <= SAMPLE_RATE * AUDIO_CLIP_SECONDS)
        val bytes = ByteBuffer.allocate(length * 2).order(ByteOrder.LITTLE_ENDIAN)
        bytes.asShortBuffer().put(samples)
        try { write(file(id), bytes.array()) } finally { bytes.array().fill(0) }
    }

    private fun indexPcm(clips: JSONArray, id: String, count: Int, start: Long, operationScope: String?,
        captureRun: String?, captureElapsed: Long?, initialStage: AudioStage?, firstFrame: Long?,
        call: CallRun?, dailySession: String?, captureStamp: String?, previous: AudioContinuation? = null,
        reviewQuietReplies: Boolean = false, keepInterview: Boolean = false): String {
        val clip = JSONObject().put("id", id).put("start", start)
            .put("samples", count).put("analyzed", false).put("utterances", JSONArray())
        previous?.let { clip.put("previousAudio", it.json()) }
        if (firstFrame != null) clip.put("cutFirst", firstFrame)
        if (captureRun != null) clip.put("captureRun", captureRun)
        if (call == null && dailySession != null) clip.put("dailySession", dailySession)
        // The daily capture writer stamps a separate session only after the user starts an
        // interview. Calls, imports, legacy blocks and ordinary restarts have no such choice.
        if (keepInterview && call == null && firstFrame != null && !captureRun.isNullOrEmpty() &&
            dailySession?.matches(recordingGroupId) == true && persisted != null) clip.keepOriginal(dailySession)
        // Never infer eligibility from an old captureRun, an import, or a pre-upgrade journal.
        // Legacy stores without a transactional index retain the original processing path.
        if (reviewQuietReplies && persisted != null && call == null && dailySession != null && captureRun != null) {
            clip.put(REVIEW_QUIET, true)
        }
        if (captureStamp != null) clip.put(CAPTURE_DURING_ERASURE, captureStamp)
        call?.stamp(clip)
        if (captureElapsed != null) clip.put("captureElapsed", captureElapsed)
        val capturedAt = System.currentTimeMillis()
        initialStage?.let { clip.startAudioTiming(it, capturedAt) }
        if (operationScope != null) clip.put("operationScope", operationScope)
            .put("capturedAt", capturedAt)
        try {
            saveClip(clip)
        } catch (failure: Exception) {
            // The encrypted PCM already exists. Apply the existing file-time retention rule
            // even if this process never restarts to scan for unindexed files.
            unindexedPcm += id
            throw failure
        }
        // Never let the live queue process PCM whose index write failed.
        clips.put(clip)
        return id
    }

    /** First called under the startup barrier, before accepting any new journal writes. */
    fun recoverDailyAudio(days: Int, now: Long, stage: () -> AudioStage): Boolean {
        val clearing by lazy(LazyThreadSafetyMode.NONE) { index.clearFiles() }
        val expired by lazy(LazyThreadSafetyMode.NONE) { index.storedIds(EXPIRED_FILES) }
        return dailyJournal.recover { block, samples ->
            val id = block.id
            checkReadable(id)
            // A killed clear can leave a checked draft and its final PCM side by side.
            if ("$PENDING_DAILY/$id" in clearing || id in deletingClips ||
                "$PENDING_DAILY/$id" in expired || "$id.pcm.enc" in expired)
                return@recover false
            val committed = clip(id)
            val start = committed?.getLong("start") ?: block.start
            if (AudioPolicy.expired(start, now, days)) {
                if (committed == null) removeUnindexedDailyAudio(id, expiry = true)
                return@recover false
            }
            val count = when {
                committed != null -> committed.getInt("samples")
                exists(id) -> {
                    // A crash between the ordinary PCM write and its database commit. A normal
                    // stop may have saved more than the last checkpoint. Keep that entire file.
                    val bytes = readPcm(id)
                    val size = try {
                        val pcm = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                        check(bytes.size % 2 == 0 && pcm.limit() in samples.size..SAMPLE_RATE * AUDIO_CLIP_SECONDS)
                        check(samples.indices.all { pcm[it] == samples[it] })
                        pcm.limit()
                    } finally { bytes.fill(0) }
                    indexPcm(index.getJSONArray("clips"), id, size, block.start, block.scope, block.run,
                        null, stage(), block.firstFrame, null, block.session, block.captureStamp,
                        reviewQuietReplies = block.reviewQuietReplies, keepInterview = block.keepInterview)
                    unindexedPcm.remove(id)
                    size
                }
                else -> {
                    add(samples, block.start, block.scope, block.run, id = id, initialStage = stage(),
                        firstFrame = block.firstFrame, dailySession = block.session, captureStamp = block.captureStamp,
                        reviewQuietReplies = block.reviewQuietReplies, keepInterview = block.keepInterview)
                    samples.size
                }
            }
            saveGaps.restored(start, start + count * 1000L / SAMPLE_RATE)
            true
        }
    }

    /** A missing live utterance is not proof of silence. Reopening after a deletion can leave
     * only the saved transcript to identify a published sentence or its continuation. */
    override fun discard(clipId: String) {
        val candidate = clip(clipId)
        if (candidate?.optBoolean("analyzed") == true) {
            // An unavailable backup is still an owner. Do not promote it to check for speech.
            val previous = candidate.audioContinuation("previousAudio")
            if (previous != null && hasStoredPcm(previous.clipId)) return
            for (saved in transcripts()) {
                val source = saved.getString("clipId")
                if (source == clipId) return
                val rows = saved.optJSONArray("utterances") ?: continue
                if (rows.objects().any { it.audioContinuation()?.clipId == clipId } && hasStoredPcm(source)) return
            }
        }
        eraseClips(setOf(clipId), { false }, { false }, emptyList(), retireDrafts = true)
    }
    // The recorder has already committed this 16-bit little endian PCM block. Never
    // walk the directory or read unindexed, in-progress or fenced audio.
    internal fun backupPcm(id: String, samples: Int): ByteArray {
        checkReadable(id)
        index
        check(id !in playbackOnlyIds)
        check(samples in 1..SAMPLE_RATE * 31 && segmentIdle() && !conversationDeletePending)
        val bytes = readPcm(id)
        if (bytes.size != samples * 2) { bytes.fill(0); throw CorruptAudioFile() }
        return bytes
    }

    override fun pcm(id: String) = decodedPcm(id, restore = true)
    override fun inspectPcm(id: String) = decodedPcm(id, restore = false)

    private fun decodedPcm(id: String, restore: Boolean): FloatArray {
        checkReadable(id)
        val bytes = readPcm(id, restore)
        try {
            if (bytes.isEmpty() || bytes.size > SAMPLE_RATE * 31 * 2 || bytes.size % 2 != 0) {
                throw CorruptAudioFile()
            }
            val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            return FloatArray(bytes.size / 2) { buf.short / 32768f }
        } finally { bytes.fill(0) }
    }
    override fun hasStoredPcm(id: String): Boolean {
        checkReadable(id)
        val target = file(id)
        return target.isFile || File(target.path + ".bak").isFile
    }

    override fun exists(id: String): Boolean = id !in playbackOnlyIds && audioAvailable(id)

    override fun retainedForPlayback(id: String): Boolean = playbackOnlyIds[id] == true && audioAvailable(id)

    private fun audioAvailable(id: String): Boolean {
        if (cutGate.unknown || id in cutGate.ids || id in deletingClips) return false
        val target = file(id)
        val backup = File(target.path + ".bak")
        // A legacy interrupted write can leave a partial main file. Match readPcm's precedence.
        if (!backup.isFile) return target.isFile
        return try {
            verifiedBackup(id, target, backup, restore = false).fill(0)
            true
        } catch (_: Exception) { false }
    }

    private fun readPcm(id: String, restore: Boolean = true): ByteArray {
        val target = file(id)
        val backup = File(target.path + ".bak")
        if (backup.isFile) return verifiedBackup(id, target, backup, restore)
        if (restore) return read(target)
        check(target.storedBytes() <= AUDIO_SEAL_BYTES + PackedPcm.MAX_PCM)
        return decrypt(target, target.readBytes(), migrate = false)
    }

    /**
     * AtomicFile would immediately rename a .bak over the main file, even before authentication.
     * Consult the committed row, never the mutable in-memory index (speaker queries run outside the lock).
     * A split or a continuation prefix may have been scrubbed without changing the file ID or length.
     * There is no proof of the backup's generation in those cases, so leave it untouched.
     */
    private fun verifiedBackup(id: String, target: File, backup: File, restore: Boolean): ByteArray {
        check(!cutGate.unknown && id !in cutGate.ids && segmentIdle() && !File(target.path + ".new").exists())
        val clip = if (dbFile.isFile) db().clips(listOf(id))[id]?.let { JSONObject(it.json) }
            else readCleanupJson(itemFile(id, META))
        check(clip != null && clip.audioClipId() == id && !clip.optBoolean("pendingImport") &&
            !clip.optBoolean("segmentSplit") && !clip.has("previousAudio") && !clip.has(QUIET_PREFIX))
        validateClipMetadata(clip)
        check(backup.storedBytes() <= AUDIO_SEAL_BYTES + PackedPcm.MAX_PCM)
        val encrypted = backup.readBytes()
        val bytes = decrypt(target, encrypted, migrate = false)
        try {
            check(bytes.size == clip.getInt("samples") * 2)
            // Period deletion can also trim an unpublished utterance without marking a split.
            // After analysis, unowned non-silent samples could belong to such an older version.
            val rows = clip.getJSONArray("utterances").objects()
            if (!clip.getBoolean("analyzed")) check(rows.isEmpty()) else {
                var end = 0
                for (row in rows.sortedBy { it.getInt("start") }) {
                    val start = row.getInt("start")
                    check((end * 2 until start * 2).all { bytes[it] == 0.toByte() })
                    end = maxOf(end, start + row.getInt("length"))
                }
                check((end * 2 until bytes.size).all { bytes[it] == 0.toByte() })
            }
            check(!cutGate.unknown && id !in cutGate.ids)
            if (restore) check(AtomicFile(target).readFully().contentEquals(encrypted))
            return bytes
        } catch (failure: Throwable) {
            bytes.fill(0)
            throw failure
        }
    }

    /** Read the committed files directly. Normal index loading also migrates files and sweeps orphans. */
    private fun publishedClipIds(protection: AudioCleanupProtection,
        hasLocalRecord: (String, String) -> Boolean): Set<String> {
        val transcripts: Map<String, List<JSONObject>>
        val clips: MutableMap<String, JSONObject>
        if (dbFile.exists()) {
            checkReadable()
            finishLegacyCleanup()
            val rows = db().read()
            transcripts = rows.transcripts.groupBy({ it.clipId }) { JSONObject(it.json) }
            clips = rows.clips.associateTo(HashMap()) { it.id to JSONObject(it.json) }
        } else {
            val head = readCleanupJson(indexFile) ?: return emptySet()
            transcripts = head.optJSONArray("transcripts")?.objects().orEmpty().groupBy { it.getString("clipId") }
            clips = readAudioItems(checkNotNull(dir.listFiles()), META, ::readCleanupFile, ::logCorruptAudioItem)
                .associateBy { it.audioClipId() }.toMutableMap()
            // The normal migration prefers the legacy head if the migration was interrupted.
            head.optJSONArray("clips")?.objects()?.forEach { clips[it.getString("id")] = it }
        }
        val published = clips.values.filter { clip ->
            clip.keptGroup() == null && clip.audioClipId() !in cutGate.ids && !protection.blocks(clip) &&
                publishedAudioClip(clip, transcripts[clip.getString("id")].orEmpty(), hasLocalRecord)
        }.mapTo(HashSet()) { it.getString("id") }
        for (clip in clips.values) {
            val ownerId = clip.audioContinuation("previousAudio")?.clipId ?: continue
            if (ownerId in published && clip.getBoolean("analyzed") && clip.getJSONArray("utterances").length() == 0 &&
                clip.keptGroup() == null && !protection.blocks(clip) && clip.continuationOwner(clips) != null) {
                published += clip.audioClipId()
            }
        }
        // Transcription of adjacent clips may still depend on the user's voice in earlier retained PCM.
        val retainedUnfinished = clips.values.filter { clip ->
            val id = clip.getString("id")
            id !in published && awaitsTranscript(clip, protection) && atomicCopyPaths(file(id)).any { it.isFile }
        }
        val unfinished = retainedUnfinished.mapTo(HashSet()) { it.optString("conversation") }
        // A captured clip still waiting for analysis may join an existing conversation on its next worker run.
        val unassigned = retainedUnfinished.filter { microphoneClip(it) && it.optString("conversation").isEmpty() }
            .mapTo(TreeSet<Long>()) { it.getLong("start") }
        for (id in published) {
            val clip = clips.getValue(id)
            val end = clip.audioEnd()
            if (unassigned.ceiling(clip.getLong("start"))?.let { it <= end + AudioPolicy.CONVERSATION_GAP_MS } == true) {
                unfinished += clip.getString("conversation")
            }
        }
        return published.filterTo(HashSet()) { clips.getValue(it).getString("conversation") !in unfinished }
    }

    fun publishedAudioPreview(protection: AudioCleanupProtection,
        hasLocalRecord: (String, String) -> Boolean): PublishedAudioPreview = synchronized(indexLoadLock) {
        val sizes = publishedClipIds(protection, hasLocalRecord).associateWith { id ->
            (atomicCopyPaths(file(id)) + atomicCopyPaths(itemFile(id, META))).sumOf { it.storedBytes() }
        }.filterValues { it > 0 }
        PublishedAudioPreview(sizes.keys, sizes.values.sum())
    }

    fun reclaimPublishedAudio(preview: PublishedAudioPreview, protection: AudioCleanupProtection,
        hasLocalRecord: (String, String) -> Boolean): ReclaimedSpace = synchronized(indexLoadLock) {
        var bytes = 0L
        var incomplete = false
        val removed = HashSet<String>()
        for (id in publishedClipIds(protection, hasLocalRecord).intersect(preview.clipIds)) {
            audioDeleteRevision++
            dailyJournal.remove(id)
            beforeRemoveClip(id)
            val audio = reclaimFiles(atomicCopyPaths(file(id)))
            bytes += audio.bytes
            if (audio.incomplete) {
                incomplete = true
                continue
            }
            removed += id
            if (dbFile.exists()) continue
            val metadata = reclaimFiles(atomicCopyPaths(itemFile(id, META)))
            bytes += metadata.bytes
            incomplete = incomplete || metadata.incomplete
        }
        if (dbFile.exists() && removed.isNotEmpty()) {
            db().write(AudioIndexChange().apply { removedClips += removed })
        }
        // Memory follows the committed rows at once; only the log flush below may need a retry.
        (loaded ?: preparedIndex?.head)?.let { index ->
            if (removed.isNotEmpty()) index.put("clips", JSONArray(index.getJSONArray("clips").objects()
                .filterNot { it.getString("id") in removed }))
        }
        if (dbFile.exists()) flushDeletes()
        ReclaimedSpace(bytes, incomplete)
    }

    private fun readCleanupJson(file: File): JSONObject? {
        val plain = readCleanupFile(file) ?: return null
        return try { JSONObject(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
    }

    private fun readCleanupFile(file: File): ByteArray? {
        checkReadable()
        val committed = File(file.path + ".bak").takeIf { it.isFile } ?: file.takeIf { it.isFile } ?: return null
        val encrypted = committed.readBytes()
        // Cleanup reads cannot create a wrapping key even when the directory has been damaged.
        if (encrypted.firstOrNull()?.toInt() in 2..PackedPcm.ARCHIVE) check(File(dir, WRAP).isFile)
        return decrypt(file, encrypted, migrate = false)
    }

    /** No partial opt-in on legacy file layouts or while removal is being settled. */
    internal fun canChangeRetention(): Boolean {
        index
        return persisted != null && !clearPending && !clearOutcomeUnknown && !conversationDeletePending &&
            deletingClips.isEmpty() && segmentIdle() && !cutGate.unknown && cutGate.ids.isEmpty() && !expiryCleanupPending
    }

    internal fun matchesCommittedRecording(review: RecordingReview): Boolean {
        if (review.group == null) {
            // A newly granted exception also needs all the publications the user reviewed.
            // A withdrawal must remain possible after a publication has gone away.
            val roots = review.roots
            val saved = db().transcripts(roots)
            val current = transcripts().filter { it.getString("recordId") in roots }
            if (current.size != roots.size || current.any { row ->
                    val committed = saved[row.getString("recordId")] ?: return@any true
                    TranscriptRow(row) != committed.copy(json = JSONObject(committed.json).toString())
                }) return false
        }
        val rows = db().clips(review.ids)
        return review.parts.all { part ->
            val row = rows[part.id] ?: return@all false
            JSONObject(row.json).recordingPart() == part
        }
    }

    /** Serialize the whole reviewed set in one index transaction. Keep live references used by
     * the recorder, but update them only after commit. On a lost response reread the durable rows. */
    internal fun writeRetention(parts: List<JSONObject>, edit: (JSONObject) -> Unit) = commitPrepared {
        check(parts.isNotEmpty() && persisted != null)
        val updated = parts.map { JSONObject(it.toString()).also(edit) }
        val rows = updated.map(::clipRow)
        try {
            writeDb { rows.forEach { clip(it) } }
        } catch (failure: Exception) {
            // A lost acknowledgement is a success only if the whole transaction is present.
            val saved = runCatching { db().clips(rows.map { it.id }) }.getOrNull()
            if (saved == null || !rows.all { saved[it.id] == it }) throw failure
        }
        parts.forEach(edit)
        val retired = parts.filter { it.playbackOnly() }
        if (retired.isNotEmpty()) {
            playbackOnlyIds = playbackOnlyIds + retired.associate { it.audioClipId() to (it.keptGroup() != null) }
            audioDeleteRevision++
        }
        parts.filter { it.keptGroup() == null }.forEach { beforeRemoveClip(it.audioClipId()) }
    }

    /** Expiry still ends processing. A later change to the phone-wide deadline cannot reopen it. */
    internal fun retireKeptAudio(days: Int, now: Long): Boolean {
        val kept = clips().filter { it.keptGroup() != null }
        if (kept.isEmpty() || !segmentIdle() || cutGate.unknown || cutGate.ids.isNotEmpty()) return false
        val roots = kept.flatMapTo(hashSetOf()) { clip ->
            clip.getJSONArray("utterances").objects().mapNotNull { it.optString("record").takeIf(String::isNotEmpty) }
        }
        val withdrawn = if (roots.isEmpty()) emptySet() else withdrawnRecordings(roots)
        // Revoke the physical blocks carrying this speech, including cross-block tails.
        // Unrelated audio in a longer interview remains covered by its original choice.
        val revoke = mutableSetOf<String>()
        for (clip in kept) {
            // A completed publication without a record may mean a tombstone, not silence.
            // Only the explicitly marked empty recognition may still be previewed.
            val rejected = clip.opt("emptyDailyText") == false
            val expiring = !clip.playbackOnly() && AudioPolicy.expired(clip.getLong("start"), now, days)
            if (withdrawn.isEmpty() && !rejected && !expiring) continue
            for (line in clip.getJSONArray("utterances").objects()) {
                // Once draft text is dropped there is no line-level boundary for redactions.
                val redactedDraft = expiring && !line.has("record") &&
                    (line.optString("text").hasSpeechMask() || line.ownText().orEmpty().hasSpeechMask())
                if (!rejected && !redactedDraft && line.optString("record") !in withdrawn) continue
                revoke += clip.audioClipId()
                line.audioContinuation()?.let { revoke += it.clipId }
            }
        }
        val affected = kept.filter { it.audioClipId() in revoke ||
            !it.playbackOnly() && AudioPolicy.expired(it.getLong("start"), now, days) }
        if (affected.isEmpty()) return false
        writeRetention(affected) { clip ->
            if (clip.audioClipId() in revoke) clip.keepOriginal(null)
            if (AudioPolicy.expired(clip.getLong("start"), now, days)) {
                clip.put(PLAYBACK_ONLY, true)
                // Keep the non-content publication marker. A stale result or an interrupted
                // publication must never become a new whole-file preview after expiry.
                clip.getJSONArray("utterances").objects().forEach { row ->
                    row.remove("text")
                    row.dropOwnText()
                }
            }
        }
        dropUnusedSpeakers(now)
        return revoke.isNotEmpty()
    }

    /** Cheap enough for every query: only touches the files of clips that just expired. */
    override fun prune(days: Int) = prune(days, System.currentTimeMillis())

    /** Each quiet selection is tied to one clip. Retire the selection with its last audio or text. */
    private fun JSONObject.dropQuietSelections(removed: Set<String>): Set<String> {
        if (removed.isEmpty()) return emptySet()
        val rooms = optJSONArray("conversations")?.objects() ?: return emptySet()
        val ids = rooms.filter { it.optString("quietOwner") in removed }.mapTo(hashSetOf()) { it.getString("id") }
        if (ids.isEmpty()) return emptySet()
        optJSONArray("clips")?.objects()?.forEach { ids.remove(it.optString("conversation")) }
        optJSONArray("transcripts")?.objects()?.forEach { ids.remove(it.optString("conversationId")) }
        if (ids.isNotEmpty()) put("conversations", JSONArray(rooms.filterNot { it.getString("id") in ids }))
        return ids
    }

    fun prune(days: Int, now: Long) {
        retireKeptAudio(days, now)
        if (days > 0) {
            val before = now - days * 86_400_000L
            forgetDailyAudio(Long.MIN_VALUE, before, expiry = true)
            saveGaps.forget(Long.MIN_VALUE, before)
        }
        // A blocked replacement must not hold the recording list or transcription
        // hostage. Keep the exact file names in the same commit that retires the rows.
        val head = index
        val retry = head.storedIds(EXPIRED_FILES)
        val (drop, keep) = clips().partition {
            it.optBoolean("pendingImport") || it.keptGroup() == null && !it.canProcessAt(now, days) ||
                (retry.isNotEmpty() && "${it.audioClipId()}$META" in retry)
        }
        val removed = drop.map { it.audioClipId() }
        if (removed.isNotEmpty()) audioDeleteRevision++
        removed.forEach(dailyJournal::discard)
        val previous = head.storedIds(EXPIRED_FILES)
        val remaining = linkedSetOf<String>()
        fun expire(target: File) {
            try { removeAtomic(target) } catch (_: AudioUnlinkFailure) { remaining += target.name }
        }
        for (name in previous) {
            if (name.startsWith("$PENDING_DAILY/")) {
                try { dailyJournal.remove(name.substringAfter('/')) } catch (_: AudioUnlinkFailure) { remaining += name }
            } else {
                check(name.isAudioItem())
                expire(File(dir, name))
            }
        }
        for (id in removed) {
            beforeRemoveClip(id)
            expire(file(id))
            if (persisted == null) expire(itemFile(id, META))
        }
        val unreadable = unreadableClipIds.size
        val standalone = matchingUnindexedClips(rescan = false) { AudioPolicy.expired(it, now, days) }
        standalone.forEach { removeUnindexedClip(it, ::expire) }
        val removedUnreadable = standalone.isNotEmpty() || unreadableClipIds.size < unreadable
        if (removed.isNotEmpty() || remaining != previous) commitPrepared {
            if (removed.isNotEmpty()) head.put("clips", JSONArray(keep))
            val selections = head.dropQuietSelections(drop.filter { it.isQuietReply() }.mapTo(hashSetOf()) { it.audioClipId() })
            if (remaining != previous) {
                if (previous.isNotEmpty()) head.removePages(EXPIRED_FILES)
                if (remaining.isNotEmpty()) head.storePages(EXPIRED_FILES, remaining)
            }
            if (persisted != null) writeDb {
                removedClips += removed
                removedConversations += selections
                if (remaining != previous) headChanges(head)
            } else if (remaining != previous || selections.isNotEmpty()) writeHead(head, verify = true)
        }
        // Conversations end by time passing, not by an event: look again once per capture gap.
        if (drop.isNotEmpty() || removedUnreadable || now - voicesSweptAt >= AudioPolicy.CONVERSATION_GAP_MS) dropUnusedSpeakers(now)
    }

    /** AtomicFile's backup takes precedence over a replacement that may not have committed. */
    private fun committedTime(file: File) =
        (File(file.path + ".bak").takeIf { it.isFile } ?: file.takeIf { it.isFile })?.lastModified()

    /**
     * The committed metadata file's modification time is the fallback when its capture time is unreadable, and
     * the PCM file's own time when no metadata exists at all. [rescan] lists the directory first (explicit
     * cleanups); retention uses the last scan, which the background reconcile refreshes.
     */
    private fun matchingUnindexedClips(rescan: Boolean, matches: (Long) -> Boolean): Set<String> {
        // A time-range cleanup can be the first operation to open the store.
        index
        if (rescan) scanUnindexedPcm()
        val selected = LinkedHashSet<String>()
        unreadableClipIds.removeAll { id ->
            val time = committedTime(File(dir, "$id$META")) ?: return@removeAll true
            if (matches(time)) selected += id
            false
        }
        val indexed = clips().mapTo(HashSet()) { it.audioClipId() }
        unindexedPcm.removeAll { id ->
            if (id in cutGate.ids || id in indexed) return@removeAll true
            // A journal owns its final copy. A recent write time must not override its capture time.
            if (File(dir, "$PENDING_DAILY/$id.enc").exists()) return@removeAll false
            val time = committedTime(File(dir, "$id.pcm.enc")) ?: return@removeAll true
            if (matches(time)) selected += id
            false
        }
        return selected
    }

    override fun unindexedBetween(from: Long, until: Long, matchRef: (String) -> Boolean) =
        matchingUnindexedClips(rescan = true) { it >= from && it < until }.also {
            // A matched ref may be the last evidence of an interrupted publication. Wait for its index.
            check(unindexedPcm.none(matchRef) && unreadableClipIds.none(matchRef)) { "Missing recording metadata" }
        }

    private fun unindexedIds(): Sequence<String> {
        if (!unindexedPcmScanned) scanUnindexedPcm()
        return (unindexedPcm.asSequence() + unreadableClipIds.asSequence()).filter(clipIdPattern::matches)
    }

    // A damaged backup can be unplayable and still contain the samples being deleted.
    override fun hasUnattributedPcm() = unindexedIds().any(::hasStoredPcm)

    /** With neither clip nor transcript, a matching source still identifies live audio, not its boundaries. */
    private fun checkUnindexedSource(matchRef: (String) -> Boolean) {
        if (unindexedIds().any { id -> matchRef(id) && hasStoredPcm(id) &&
            transcripts().none { it.getString("clipId") == id } }) throw UnknownAudioRange("Missing recording metadata")
    }

    private fun removeUnindexedClip(id: String, remove: (File) -> Unit = ::removeAtomic) {
        remove(File(dir, "$id.pcm.enc"))
        if (id in unreadableClipIds) remove(File(dir, "$id$META"))
        unreadableClipIds.remove(id)
        unindexedPcm.remove(id)
    }

    /** Called with the writer lock held during a requested rollback. A first AtomicFile write
     * can die before rename. Never touch either side of a recoverable commit or a journal. */
    internal fun discardUncommittedPcm() {
        check(formats.legacy && migrationAllowed())
        val indexed = clips().mapTo(HashSet()) { it.audioClipId() }
        val names = checkNotNull(dir.list()).toSet()
        var discarded = false
        for (name in names) {
            if (!name.endsWith(".pcm.enc.new")) continue
            val id = name.removeSuffix(".pcm.enc.new")
            if (!clipIdPattern.matches(id) || id in indexed || id in unreadableClipIds ||
                "$id.pcm.enc" in names || "$id.pcm.enc.bak" in names || "$id$META" in names ||
                "$id$META.bak" in names || "$id$META.new" in names || File(dir, "$PENDING_DAILY/$id.enc").exists()) continue
            val stage = File(dir, name)
            if (!stage.isFile || !OsConstants.S_ISREG(Os.lstat(stage.path).st_mode)) continue
            check(stage.delete())
            unindexedPcm.remove(id)
            discarded = true
        }
        if (discarded) syncAudioDirectory()
    }

    /** Refreshes which PCM files no clip refers to; deletes nothing. */
    private fun scanUnindexedPcm(indexed: Set<String> = clips().mapTo(HashSet()) { it.audioClipId() }) {
        val found = unindexedAudioFiles(checkNotNull(dir.listFiles()) { "录音目录无法读取" }, indexed + cutGate.ids)
            .mapTo(HashSet()) { it.name.substringBefore(".pcm.enc") }
        unindexedPcm.clear()
        unindexedPcm += found
        unindexedPcmScanned = true
    }

    /** Settings can open before the background reconcile. Reuse its inventory on subsequent refreshes. */
    override fun unindexedAudioCount(): Int = unindexedIds().distinct().count(::hasStoredPcm)

    // Only queried for an otherwise empty library. A skipped voice or torn staging file
    // needs an explicit clear, but is neither a playable recording nor a restore candidate.
    override fun hasResidualAudioFiles(): Boolean =
        expiryCleanupPending || listNames().any { it.audioBaseName().isAudioItem() && File(dir, it).isFile } ||
            dailyJournal.hasResidualFiles()

    /**
     * Count each recording once. Until its index commit, the journal owns the stop-time file too.
     * Only standalone PCM and unreadable metadata follow file time.
     */
    fun retentionTimes(): List<Long> {
        val clips = clips()
        val indexed = clips.mapTo(HashSet()) { it.audioClipId() }
        scanUnindexedPcm(indexed)
        val unindexedTimes = mutableMapOf<String, Long>()
        dailyJournal.forEachBlock { id, start, _ ->
            if (id !in indexed && id !in cutGate.ids) unindexedTimes[id] = start
        }
        for (id in unindexedPcm) if (id !in unindexedTimes) {
            committedTime(File(dir, "$id.pcm.enc"))?.let { unindexedTimes[id] = it }
        }
        for (id in unreadableClipIds) {
            val time = committedTime(File(dir, "$id$META")) ?: continue
            // Either the unreadable metadata or an expired checkpoint can remove the same file.
            unindexedTimes[id] = minOf(time, unindexedTimes[id] ?: time)
        }
        return clips.filterNot { it.optBoolean("pendingImport") || it.keptGroup() != null }
            .map { it.getLong("start") } + unindexedTimes.values
    }

    /** Forgets clips without PCM and rescans unindexed PCM; deletes no PCM. */
    fun sweep() {
        if (persisted == null) scanUnindexedPcm() else reconcileFiles()
        dropUnusedSpeakers()
    }

    /**
     * Forgets clips whose PCM is gone and inventories PCM no clip refers to. Both can follow a crash between two
     * writes, so this runs in the background after startup (and on explicit cleanup), never on the first screen's
     * path. Caller holds the runtime lock, like every writer of this store.
     */
    fun reconcileFiles() {
        // Also retry notices on idle phones that keep audio indefinitely.
        saveGaps.flush()
        index
        if (persisted == null || cutGate.unknown) return
        // An unreadable directory is not an empty one: skip this pass rather than forget every clip.
        val names = dir.list()?.toHashSet()
        if (names == null) {
            Log.w("TacitAudio", "Audio reconcile skipped: directory unreadable")
            return
        }
        // The journal may be the remaining copy of a shared block. Its index still
        // identifies the two owners and must survive until the selected part is gone.
        val held = deletionBoundaries().keys
        val missing = clips().map { it.audioClipId() }.filter {
            it !in held && "$it.pcm.enc" !in names && "$it.pcm.enc.bak" !in names
        }
        if (missing.isNotEmpty()) {
            val gone = missing.toSet()
            commitPrepared {
                index.put("clips", JSONArray(clips().filterNot { it.audioClipId() in gone }))
                val selections = index.dropQuietSelections(gone)
                writeDb {
                    removedClips += gone
                    removedConversations += selections
                }
            }
            Log.w("TacitAudio", "Forgot ${missing.size} audio clips without PCM")
        }
        scanUnindexedPcm()
    }
    /** Deletes voices [unusedVoices] no longer needs; returns how many. Transcripts keep their "对方 N" numbers. */
    internal fun dropUnusedSpeakers(now: Long = System.currentTimeMillis()): Int {
        // A skipped clip may still refer to otherwise unreferenced voices.
        if (cutGate.ids.isNotEmpty() || unreadableClipIds.isNotEmpty() || !voiceSweepAllowed()) return 0
        voicesSweptAt = now
        val drop = unusedVoices(speakers(), clips().filterNot { it.playbackOnly() }, localVoiceprint(), now)
        if (drop.isEmpty()) return 0
        val gone = drop.mapTo(HashSet()) { it.getString("id") }
        // Optional maintenance: a failure (say, legacy cleanup not yet possible) must not fail the caller, which
        // may be the first recording after a start. The next sweep tries again.
        try {
            removeSpeakers(gone)
        } catch (error: Exception) {
            voicesSweptAt = 0
            Log.w("TacitAudio", "Voice sweep postponed: ${error.javaClass.simpleName}")
            return 0
        }
        return gone.size
    }

    /** Forgets these voices in memory and on disk. Transcripts keep the labels they were written with. */
    internal fun removeSpeakers(ids: Set<String>) {
        // Disk first, so a failed write leaves memory matching what is stored.
        val remaining = speakers().filter { it.getString("id") !in ids }
        if (persisted == null) ids.forEach { removeAtomic(itemFile(it, SPEAKER)) }
        else writeDb { removedSpeakers += ids }
        index.put("speakers", JSONArray(remaining))
    }

    override fun fragmentClips() = readFragmentClips()

    fun deleteRecord(deletion: AudioRecordDeletion, wireRef: (String) -> String) =
        deleteRecord(deletion.id) { deletion.sourceRef != null && wireRef(it) == deletion.sourceRef }

    fun deleteRecord(recordId: String, matchRef: (String) -> Boolean = { false }) {
        beforeDeletion()
        checkUnindexedSource(matchRef)
        eraseRecord(recordId, matchRef)
        dropUnusedSpeakers()
        flushDeletes()
    }

    /** A preview cannot erase records or acknowledge a request. I/O failures still stop confirmation. */
    fun hasUnknownRecordingRange(recordIds: Set<String>, matchRef: (String) -> Boolean): Boolean = try {
        checkUnindexedSource(matchRef)
        planRecordErasure(recordIds, matchRef)
        false
    } catch (_: UnknownAudioRange) { true }

    /** Local activity deletion: like [deleteRecord] for several records, without the voice sweep. */
    fun deleteRecords(recordIds: Set<String>, matchRef: (String) -> Boolean) {
        beforeDeletion()
        checkUnindexedSource(matchRef)
        eraseRecords(recordIds, matchRef)
        flushDeletes()
    }

    /**
     * Before a requested deletion touches PCM or rows: load the index (which may migrate right now), then finish
     * any legacy cleanup. Either failing leaves every file and row as it was.
     */
    private fun beforeDeletion() {
        // A range can be silenced in place, without changing a clip's length
        // or leaving a text tombstone. Invalidate any PCM read before this lock.
        audioDeleteRevision++
        index
        if (persisted != null) finishLegacyCleanup()
    }

    /**
     * Ends every deletion the user asked for: rewritten clip rows (a sentence cut from a clip) and removed rows
     * alike leave old text in the write-ahead log until a checkpoint copies the file and truncates the log.
     * Throws when a reader blocked it, so the caller retries; the retry checkpoints again even if nothing is left.
     */
    private fun flushDeletes() {
        if (dbFile.exists()) check(db().checkpoint()) { "录音索引日志未清空" }
        if (clearMarker.isFile) check(clearMarker.delete()) { "Pending audio checkpoint cleanup failed" }
        if (deleteMarker.isFile) check(deleteMarker.delete()) { "Pending deletion checkpoint cleanup failed" }
    }

    /** False means a torn final file has uncertain overlap. Finish withdrawing the selected
     * transcripts before reporting that partial failure to the user. */
    fun deleteBetween(from: Long, until: Long, publishedIds: Set<String> = emptySet(),
        matchRef: (String) -> Boolean = { false }, beforeErase: () -> Unit = {}): Boolean {
        beforeDeletion()
        var complete = true
        erasePeriod(from, until, publishedIds, matchRef) {
            beforeErase()
            check(saveGaps.forget(from, until)) { "Recording gap cleanup incomplete" }
            complete = forgetDailyAudio(from, until)
        }
        dropUnusedSpeakers()
        flushDeletes()
        return complete
    }

    /**
     * Only what the authenticated computer explicitly asked for: recordings started before [before] and the
     * conversations in [refs]. Never applies a retention period; running it again gives the same result.
     */
    fun applyExplicitCleanup(before: Long?, refs: Set<String>, beforeErase: () -> Unit = {}, wireRef: (String) -> String) {
        if (before == null && refs.isEmpty()) return
        beforeDeletion()
        val expired = if (before == null) emptySet() else matchingUnindexedClips(rescan = true) { it < before }
        if (refs.isNotEmpty()) checkUnindexedSource { it !in expired && wireRef(it) in refs }
        eraseRemoteRecords(refs, beforeErase = {
            beforeErase()
            if (before != null) {
                check(saveGaps.forget(Long.MIN_VALUE, before)) { "Recording gap cleanup incomplete" }
                forgetDailyAudio(Long.MIN_VALUE, before)
            }
        }, wireRef = wireRef)
        expired.forEach { removeUnindexedClip(it) }
        if (before != null) {
            erase(clips().filter { it.getLong("start") < before }.mapTo(HashSet()) { it.audioClipId() }, { false }, { false })
        }
        sweep()
        flushDeletes()
    }

    /** Only needed when a previous version did not persist the exact time of a reply. */
    internal fun hasAudioBefore(until: Long): Boolean {
        if (clips().any { it.getLong("start") < until && hasStoredPcm(it.audioClipId()) }) return true
        if (matchingUnindexedClips(rescan = true) { it < until }.any(::hasStoredPcm)) return true
        var found = false
        dailyJournal.forEachBlock { _, start, samples -> if (start < until && samples > 0) found = true }
        return found
    }

    /** Overwrite only the selected PCM bytes, preserving exact sample positions and duration. */
    override fun silenceSamples(id: String, ranges: List<IntRange>): Boolean {
        checkReadable(id)
        dailyJournal.remove(id)
        // Stop already decoded playback just as we do when removing a whole file.
        beforeRemoveClip(id)
        val target = file(id)
        // If the index is lost, retention and time-range deletion still use the recording's file time.
        val modified = checkNotNull(committedTime(target))
        val bytes = readPcm(id)
        try {
            silencePcm(bytes, ranges)
            // Older AtomicFile moves the good copy to .bak before writing. After a crash we cannot
            // safely promote an undated backup of a split recording. Keep the main file until rename.
            val sealed = sealFile(target.name, bytes)
            val staged = File(target.path + ".new")
            if (staged.isFile) check(staged.delete())
            check(staged.createNewFile())
            try {
                staged.outputStream().use {
                    it.write(sealed)
                    check(staged.setLastModified(modified))
                    it.fd.sync()
                }
                check(staged.renameTo(target)) { "Audio replacement failed" }
            } finally { staged.delete() }
            check(!File(target.path + ".bak").exists() && !staged.exists() &&
                target.readBytes().contentEquals(sealed)) { "Audio replacement incomplete" }
            syncDirectory(dir)
            return bytes.all { it == 0.toByte() }
        } finally { bytes.fill(0) }
    }

    // Only the isolated cut writer may bypass the ordinary index (loading it can migrate or sweep files).
    internal fun segmentFiles(probe: (String) -> Unit = {}) = SegmentDeleteFiles(
        dir, ::sealFile,
        { file -> EncryptedAudioStore(dir, openKeystoreKey).decrypt(file, file.readBytes(), migrate = false) },
        probe,
    )

    /** Removes retained untranscribed clips of a conversation; never deletes published transcripts. */
    override fun deleteConversationAudio(conversationId: String, clipIds: Set<String>): DeleteConversationAudioResult {
        beforeDeletion()
        if (conversationDeletePending) return DeleteConversationAudioResult.PREVIOUS_PENDING
        val result = eraseConversationAudio(conversationId, clipIds) { prefixes ->
            // No files have changed yet. A crash after the first scrub must not let
            // prepared text be published from the old database or legacy metadata.
            val head = index
            commitPrepared {
                head.put(DELETE_SCENE, conversationId)
                head.storePages(DELETE_CLIPS, clipIds)
                val byId = if (prefixes.isEmpty()) emptyMap() else clips().associateBy { it.audioClipId() }
                head.storePages(DELETE_PREFIXES, prefixes.map { (id, prefix) ->
                    val start = byId[id]?.getLong("start") ?: byId[prefix.clipId]?.audioEnd()
                    prefix.json().put("target", id).put("start", start)
                })
                saveDeletionHead(head)
            }
            deletingClips = clipIds.toSet()
        }
        if (result == DeleteConversationAudioResult.CHANGED) return result
        if (result == DeleteConversationAudioResult.DELETED) dropUnusedSpeakers()
        else if (persisted == null) syncDirectory(dir) // A previous attempt may have failed its last sync.
        flushDeletes()
        return result
    }

    private fun saveDeletionHead(head: JSONObject) {
        if (persisted == null) {
            writeHead(head, verify = true)
            syncDirectory(dir)
        } else writeDb { headChanges(head) }
    }

    override fun eraseScene(scene: String, clips: Set<String>, removeScene: Boolean, rewritten: List<JSONObject>) {
        check(index.getString(DELETE_SCENE) == scene)
        eraseClips(clips, { removeScene && it.getString("id") == scene }, { false }, rewritten,
            retireDrafts = false, completeScene = true)
        deletingClips = emptySet()
    }

    override fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean,
        removeTranscript: (JSONObject) -> Boolean) = erase(clipIds, removeConversation, removeTranscript, emptyList())

    override fun erase(
        clipIds: Set<String>,
        removeConversation: (JSONObject) -> Boolean,
        removeTranscript: (JSONObject) -> Boolean,
        rewritten: List<JSONObject>,
    ) = eraseClips(clipIds, removeConversation, removeTranscript, rewritten, retireDrafts = false)

    private fun eraseClips(
        clipIds: Set<String>,
        removeConversation: (JSONObject) -> Boolean,
        removeTranscript: (JSONObject) -> Boolean,
        rewritten: List<JSONObject>,
        retireDrafts: Boolean,
        completeScene: Boolean = false,
    ) {
        val previous = index
        val (removedText, retainedText) = transcripts().partition(removeTranscript)
        val existingConversations = previous.optJSONArray("conversations")?.objects()
        val retainedConversations = existingConversations?.filterNot(removeConversation)
        val conversationsChanged = existingConversations != null && retainedConversations != null &&
            retainedConversations.size != existingConversations.size
        if (!completeScene && clipIds.isEmpty() && rewritten.isEmpty() && retainedText.size == transcripts().size && !conversationsChanged) {
            // A previous attempt may have replaced the legacy head but failed its final directory sync.
            if (persisted == null) syncDirectory(dir)
            return
        }
        val replacements = rewritten.associateBy { it.audioClipId() }
        val retainedClips = clips().mapNotNull { clip ->
            val id = clip.audioClipId()
            if (id in clipIds) null else replacements[id] ?: clip
        }
        if (previous.has(CLEAR_FILES) && removedText.isNotEmpty()) {
            // An interrupted clear may have removed the PCM before the journal. A saved
            // sentence can still identify both its origin and a tail with no transcript.
            // Only retire copies already covered by that clear, before forgetting the links.
            val clearing = previous.clearFiles()
            val linked = buildSet {
                for (row in removedText) {
                    add(row.getString("clipId"))
                    for (line in row.optJSONArray("utterances")?.objects().orEmpty()) {
                        line.audioContinuation()?.let { add(it.clipId) }
                    }
                }
            }
            for (id in linked) if ("$PENDING_DAILY/$id" in clearing) dailyJournal.remove(id)
        }
        val (unindexed, indexed) = clipIds.partition { it in unindexedPcm || it in unreadableClipIds }
        // A committed clear can already have removed the row while both audio copies remain.
        // Keep the transcript and the pending activity if either unlink fails.
        unindexed.forEach { id ->
            dailyJournal.remove(id)
            removeUnindexedClip(id)
        }
        indexed.forEach { removePcm(it, retireDraft = retireDrafts) }
        // Discarding an inaccessible draft may have recorded a cleanup in this head.
        val names = previous.keys().asSequence().toList().toTypedArray()
        val updated = JSONObject(previous, names)
            .put("clips", JSONArray(retainedClips))
            .put("transcripts", JSONArray(retainedText))
        if (retainedConversations != null) updated.put("conversations", JSONArray(retainedConversations))
        updated.dropQuietSelections(clipIds + removedText.map { it.getString("clipId") })
        if (completeScene) {
            // Retire the plan in the SAME index write as its replacements. A lost
            // commit response then leaves either the full plan or just a checkpoint.
            if (persisted != null) {
                check(deleteMarker.createNewFile() || deleteMarker.isFile)
                syncDirectory(dir)
            }
            updated.remove(DELETE_SCENE)
            updated.removePages(DELETE_CLIPS)
            updated.removePages(DELETE_PREFIXES)
        }
        commitPrepared {
            if (persisted == null) {
                // Old metadata could recreate a removed transcript. Make its replacement durable first.
                rewritten.forEach { writeItem(META, it, verify = true) }
                indexed.forEach(::removeMeta)
                // On retry the replacements may already be visible, but their sync may have failed.
                syncDirectory(dir)
                writeHead(updated, verify = true)
                syncDirectory(dir)
            } else writeDb {
                removedClips += indexed
                rewritten.forEach { clip(clipRow(it)) }
                headChanges(updated)
            }
        }
        loaded = updated
    }

    private fun removePcm(id: String, retireDraft: Boolean = false) {
        if (retireDraft) dailyJournal.discard(id) else dailyJournal.remove(id)
        // The player may already hold decoded samples, even if the request has not started playing yet.
        beforeRemoveClip(id)
        removeAtomic(file(id))
    }
    private fun removeMeta(id: String) = removeAtomic(itemFile(id, META))
    internal fun removeAtomic(target: File) {
        checkReadable(target.name.substringBefore('.'))
        listOf(target, File(target.path + ".bak"), File(target.path + ".new")).forEach(::unlinkAudioFile)
    }
    fun clear(captureGeneration: Long = 0, pending: ExplicitAudioHold? = null, beforeErase: () -> Unit = {}) {
        require(pending == null || finishExplicitClear != null)
        check(cutGate.ids.isEmpty())
        beforeDeletion()
        check(!clearPending && !index.has(DELETE_SCENE)) { "An earlier audio deletion is still pending" }
        // Bind the exact file inventory to the same commit as the removal of the clip and
        // voice rows. A reader can never see both an empty index and a lost cleanup request.
        val names = listNames().mapTo(LinkedHashSet()) { it.audioBaseName() }
        names.retainAll { it.isAudioItem() }
        dailyJournal.idsForClear().mapTo(names) { "$PENDING_DAILY/$it" }
        val cleared = JSONObject().put("clips", JSONArray()).put("speakers", JSONArray())
            .put("transcripts", JSONArray(transcripts()))
            .put("conversations", index.optJSONArray("conversations") ?: JSONArray())
            .put(LOCAL_VOICE, JSONObject().put("seed", "settled"))
        cleared.dropQuietSelections(clips().filter { it.isQuietReply() }.mapTo(hashSetOf()) { it.audioClipId() })
        cleared.storePages(CLEAR_FILES, names)
        // A retry may run in a new process after new cleanup requests have
        // arrived. Only this snapshot is covered by the committed inventory.
        if (pending != null) {
            cleared.storePages(CLEAR_REFS, pending.refs)
            cleared.put(CLEAR_BEFORE, pending.before)
        }
        val gaps = atomicCopyPaths(gapFile).filter { it.isFile }.map { it.cutDigest() }
        if (gaps.isNotEmpty()) cleared.put(CLEAR_GAPS, JSONArray(gaps))
        val database = if (persisted == null) null else db()
        try {
            commitPrepared {
                if (database == null) writeHead(cleared, verify = true)
                else writeDb { clearClips = true; clearSpeakers = true; headChanges(cleared) }
                loaded = cleared
                playbackOnlyIds = emptyMap()
            }
        } catch (failure: Exception) {
            // A full disk may reject the transaction, or the write may fail after commit.
            // Only the second case owns the old capture. If the narrow probe fails, read
            // the durable head, never the pre-transaction in-memory snapshot.
            val committed = try {
                if (database != null) database.state(CLEAR_FILES) != null
                else readCleanupJson(indexFile)?.has(CLEAR_FILES) == true
            } catch (probe: Exception) {
                failure.addSuppressed(probe)
                try {
                    index.has(CLEAR_FILES)
                } catch (reload: Exception) {
                    failure.addSuppressed(reload)
                    synchronized(indexLoadLock) { forgetIndex() }
                    undecidedClear = captureGeneration
                    throw failure
                }
            }
            if (committed) {
                saveGaps.clearedByIndex()
                beforeErase()
            }
            throw failure
        }
        saveGaps.clearedByIndex()
        beforeErase()
        unreadableClipIds.clear()
        unindexedPcmScanned = false
        retryClear()
    }

    private data class Boundary(val prefix: AudioContinuation, val start: Long?)

    private fun deletionBoundaries(head: JSONObject = index): Map<String, Boundary> {
        if (!head.has(DELETE_SCENE)) return emptyMap()
        val selected = head.storedIds(DELETE_CLIPS)
        return buildMap {
            head.forEachPage(DELETE_PREFIXES) { page ->
                for (entry in page.objects()) {
                    val target = entry.getString("target")
                    val prefix = AudioContinuation(entry.getString("clipId"), entry.getInt("samples"))
                    check((target in selected || prefix.clipId in selected) && prefix.clipId != target)
                    check(prefix.samples in 1..SAMPLE_RATE * AUDIO_CLIP_SECONDS)
                    val start = if (entry.has("start")) entry.getLong("start") else null
                    check(put(target, Boundary(prefix, start)) == null)
                }
            }
        }
    }

    /** Only recover a shared file if its final copy vanished while deletion was interrupted.
     * Silence the selected samples before writing, even if the next index write also fails. */
    private fun restoreSharedDraft(id: String, boundary: Boundary) {
        val prefix = boundary.prefix
        val deleteStart = prefix.clipId in deletingClips
        if ((deleteStart && id in deletingClips) || hasStoredPcm(id)) return
        dailyJournal.readForDeletion(id) { block, samples ->
            check(block.start == boundary.start)
            val original = clip(id)
            if (original != null) {
                check(original.getLong("start") == block.start && original.audioContinuation("previousAudio") == prefix)
            } else check(deleteStart)
            val length = original?.getInt("samples") ?: maxOf(samples.size, prefix.samples)
            check(prefix.samples <= length)
            val split = minOf(prefix.samples, samples.size)
            if (deleteStart) samples.fill(0, 0, split) else samples.fill(0, split)
            // Preserve the original time axis even when the last checkpoint was short.
            val missingFrom = if (deleteStart) maxOf(samples.size, prefix.samples) else samples.size
            val missingTo = if (deleteStart) length else prefix.samples
            if (missingFrom < missingTo) saveGaps.failed(block.start + missingFrom * 1000L / SAMPLE_RATE,
                block.start + (missingTo * 1000L + SAMPLE_RATE - 1) / SAMPLE_RATE)
            writePcm(id, samples, length)
            if (original == null) {
                indexPcm(index.getJSONArray("clips"), id, length, block.start, block.scope, block.run, null,
                    AudioStage.QUEUE, block.firstFrame, null, block.session, block.captureStamp, prefix)
                unindexedPcm.remove(id)
            }
        }
    }

    /** Never re-run clear() on retry. New clips, journal blocks, gaps and voices can now exist. */
    fun retryClear() {
        // The first gap read may have failed while the index was unavailable.
        resolveClearOutcome()
        saveGaps.load()
        if (index.has(DELETE_SCENE)) {
            beforeDeletion()
            val boundaries = deletionBoundaries()
            for ((id, boundary) in boundaries) restoreSharedDraft(id, boundary)
            val erased = boundaries.filterValues { it.prefix.clipId in deletingClips }.mapValues { it.value.prefix }
            resumeConfirmedSpeech(index.getString(DELETE_SCENE), deletingClips, erased)
        }
        if (deleteMarker.isFile) dropUnusedSpeakers()
        val head = index
        if (head.has(CLEAR_FILES)) {
            check(cutGate.ids.isEmpty())
            removeClearedGaps(head)
            val current = clips().mapTo(HashSet()) { it.audioClipId() }
            speakers().mapTo(current) { it.getString("id") }
            // Never leave a journal as the only copy of a continuation after a partial clear.
            val (drafts, items) = head.clearFiles().partition { it.startsWith("$PENDING_DAILY/") }
            for (name in drafts) dailyJournal.remove(name.substringAfter('/'))
            if (drafts.isNotEmpty()) File(dir, PENDING_DAILY).takeIf { it.isDirectory }?.let(syncDirectory)
            for (name in items) {
                check(name.isAudioItem())
                if (name.substringBefore('.') !in current) removeAtomic(File(dir, name))
            }
            if (persisted != null) check(clearMarker.createNewFile() || clearMarker.isFile)
            syncAudioDirectory()
            unindexedPcmScanned = false
            // The files are durably gone. Keep both checkpoints until the Vault
            // confirms, so interruption on either side is safe to repeat.
            if (head.has(CLEAR_REFS)) {
                val before = if (head.has(CLEAR_BEFORE)) head.getLong(CLEAR_BEFORE) else null
                checkNotNull(finishExplicitClear)(before, head.storedIds(CLEAR_REFS))
            }
            commitPrepared {
                head.removePages(CLEAR_FILES)
                if (head.has(CLEAR_REFS)) head.removePages(CLEAR_REFS)
                head.remove(CLEAR_BEFORE)
                head.remove(CLEAR_GAPS)
                if (persisted == null) writeHead(head, verify = true) else writeDb { headChanges(head) }
            }
        }
        if (!clearMarker.isFile && !conversationDeletePending) return
        flushDeletes()
    }
    private fun file(id: String): File {
        require(clipIdPattern.matches(id))
        return File(dir, "$id.pcm.enc")
    }
    internal fun itemFile(id: String, suffix: String): File {
        require(Regex("[A-Za-z0-9-]{1,64}").matches(id)) { "Invalid audio item id" }
        return File(dir, "$id$suffix")
    }
    /** Everything the index holds in memory, as text; only for tests that check what was or was not saved. */
    @androidx.annotation.VisibleForTesting
    internal fun indexText(): String = index.toString()
    /** Writes an encrypted file exactly as the store does; only for migration tests that need a legacy layout. */
    @androidx.annotation.VisibleForTesting
    internal fun writeLegacy(name: String, plain: ByteArray) { loaded = null; preparedIndex = null; persisted = null; write(File(dir, name), plain) }
    @androidx.annotation.VisibleForTesting
    internal fun writeLegacyIndex(plain: ByteArray) = writeLegacy(indexFile.name, plain)
    @androidx.annotation.VisibleForTesting
    internal fun legacyHeadText(): String = read(indexFile).let { try { String(it, Charsets.UTF_8) } finally { it.fill(0) } }
    /** Writes the legacy Keystore-encrypted layout; only for tests that need version 1 files on disk. */
    @androidx.annotation.VisibleForTesting
    internal fun writeVersion1(name: String, plain: ByteArray) { loaded = null; preparedIndex = null; persisted = null; atomicWrite(File(dir, name), sealWith(keystoreKey, 1, name, plain)) }
    @androidx.annotation.VisibleForTesting
    internal fun writeVersion3(name: String, plain: ByteArray) {
        val packed = checkNotNull(PcmDeflate.pack(plain))
        try { atomicWrite(File(dir, name), sealWith(dataKey, 3, "pcm-deflate-v1/$name", packed)) }
        finally { packed.fill(0) }
    }
    /** Whether the index is read from the database (true) or from the legacy files (false). */
    @androidx.annotation.VisibleForTesting
    internal fun usesIndexDb(): Boolean { index; return persisted != null }
    /** The database the cut and the tests read directly; only once it exists. */
    internal fun indexDbOrNull(): AudioIndexDb? = if (dbFile.exists()) db().also(::finishLegacyCleanup) else null
    @androidx.annotation.VisibleForTesting
    internal fun versionOf(name: String) = version(File(dir, name))
    internal val formats = AudioFileFormats(dir, indexLoadLock, ::migrationAllowed, ::syncAudioDirectory, ::convertPcm,
        { file, bytes -> decrypt(file, bytes, migrate = false) })

    private fun syncAudioDirectory() = syncDirectory(dir)

    private fun packedPayload(file: File, all: ByteArray): ByteArray {
        if (!file.name.endsWith(".pcm.enc")) throw CorruptAudioFile()
        val version = all[0].toInt()
        return openFile(readKey { dataKey }, all, version, PackedPcm.binding(version, file.name))
    }

    // Existing registrations bind the original v2 ciphertext. Preparation and crash recovery
    // separately require the exact file currently on disk, even after a storage-only conversion.
    internal fun cutDigests(file: File): Pair<String, String> {
        val sealed = file.readBytes()
        val actual = java.util.Base64.getEncoder().encodeToString(java.security.MessageDigest.getInstance("SHA-256").digest(sealed))
        if (sealed.firstOrNull()?.toInt() !in PackedPcm.versions) return actual to actual
        val payload = packedPayload(file, sealed)
        try { return actual to java.util.Base64.getEncoder().encodeToString(PackedPcm.originalDigest(payload)) }
        finally { payload.fill(0) }
    }

    private fun convertPcm(file: File, old: ByteArray, pcm: ByteArray, restore: Boolean): ByteArray? {
        val version = old[0].toInt()
        if (restore) {
            if (version == 3) return sealWith(dataKey, 2, file.name, pcm)
            val payload = packedPayload(file, old)
            try { return PackedPcm.restoreOriginal(version, payload, dataKey, file.name) }
            finally { payload.fill(0) }
        }
        val raw = when (version) {
            PackedPcm.FLAC -> null
            2 -> old
            else -> sealWith(dataKey, 2, file.name, pcm)
        }
        val flac = if (raw == null) packedPayload(file, old) else PackedPcm.pack(pcm, raw)
        try {
            val smaller = PackedPcm.smallerArchive(pcm, flac, raw)
            if (smaller != null) {
                try { return sealPacked(file.name, PackedPcm.ARCHIVE, smaller).takeIf { it.size < old.size } }
                finally { smaller.fill(0) }
            }
            // Already FLAC and no further gain: keep the exact old ciphertext.
            if (raw == null || flac == null || flac.size + AUDIO_SEAL_BYTES >= old.size) return null
            return sealPacked(file.name, PackedPcm.FLAC, flac)
        } finally { flac?.fill(0) }
    }

    private fun sealPacked(name: String, version: Int, payload: ByteArray) =
        sealWith(dataKey, version, PackedPcm.binding(version, name), payload)

    private fun sealFile(name: String, plain: ByteArray): ByteArray {
        val raw = sealWith(dataKey, 2, name, plain)
        if (!name.endsWith(".pcm.enc") || formats.legacy) return raw
        val packed = PackedPcm.pack(plain, raw) ?: return raw
        return try { sealPacked(name, PackedPcm.FLAC, packed) } finally { packed.fill(0) }
    }
    private fun write(file: File, plain: ByteArray, verify: Boolean = false) {
        val sealed = sealFile(file.name, plain)
        atomicWrite(file, sealed)
        // AtomicFile can report a failed rename only in the log. Neither sibling may undo a deletion.
        if (verify) check(!File(file.path + ".bak").exists() && !File(file.path + ".new").exists() &&
            file.readBytes().contentEquals(sealed)) { "Audio index replacement incomplete" }
    }
    private fun atomicWrite(file: File, sealed: ByteArray) {
        val atomic = AtomicFile(file)
        val stream = atomic.startWrite()
        try { stream.write(sealed); atomic.finishWrite(stream) } catch (e: Exception) { atomic.failWrite(stream); throw e }
    }
    private fun read(file: File, migrate: Boolean = false): ByteArray =
        decrypt(file, AtomicFile(file).readFully(), migrate)

    private fun decrypt(file: File, all: ByteArray, migrate: Boolean): ByteArray =
        when (all.firstOrNull()) {
            PackedPcm.FLAC.toByte(), PackedPcm.ARCHIVE.toByte() -> {
                val payload = packedPayload(file, all)
                try { PackedPcm.unpack(all[0].toInt(), payload) } finally { payload.fill(0) }
            }
            3.toByte() -> {
                if (!file.name.endsWith(".pcm.enc")) throw CorruptAudioFile()
                val packed = openFile(readKey { dataKey }, all, 3, "pcm-deflate-v1/${file.name}")
                try { PcmDeflate.unpack(packed) } finally { packed.fill(0) }
            }
            2.toByte() -> openFile(readKey { dataKey }, all, 2, file.name)
            1.toByte() -> openFile(readKey { keystoreKey }, all, 1, file.name).also { plain ->
                // Rewriting costs one in-process encryption; the Keystore decryption above was the slow part.
                if (migrate) write(file, plain)
            }
            else -> throw CorruptAudioFile()
        }
    private inline fun readKey(key: () -> SecretKey): SecretKey =
        try { key() } catch (error: Exception) { throw AudioProcessingUnavailable(error) }

    /** Resolve the shared key before entering this file's corruption boundary. */
    private fun openFile(key: SecretKey, all: ByteArray, version: Int, name: String): ByteArray {
        if (all.size < AUDIO_SEAL_BYTES) throw CorruptAudioFile()
        return try { openWith(key, all, version, name) }
        catch (error: BadPaddingException) { throw CorruptAudioFile(error) }
    }
    /** Only the first byte: the check runs over every file, PCM included, before the key exists. */
    private fun version(file: File): Int? = runCatching { file.inputStream().use { it.read() }.takeIf { it >= 0 } }.getOrNull()
    private fun sealWith(key: SecretKey, version: Int, name: String, plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        val encrypted = cipher.doFinal(plain)
        return byteArrayOf(version.toByte()) + cipher.iv + encrypted
    }
    private fun openWith(key: SecretKey, all: ByteArray, version: Int, name: String): ByteArray {
        require(all.size >= AUDIO_SEAL_BYTES && all[0] == version.toByte()) { "Invalid encrypted audio" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, all.copyOfRange(1, 13)))
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(all, 13, all.size - 13)
    }
}

internal const val AUDIO_SEAL_BYTES = 1 + 12 + 16 // format byte, IV, GCM tag
private const val PENDING_DAILY = "daily-pending"
private fun hasPendingDailyAudio(dir: File): Boolean {
    val pending = File(dir, PENDING_DAILY)
    return pending.isDirectory && pending.list()?.isEmpty() != true
}

internal fun openAudioKeystoreKey(dir: File): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    check(ks.containsAlias("tacit.audio.v1") || !hasPendingDailyAudio(dir) && dir.listFiles().orEmpty().none {
        it.name.endsWith(".enc") || it.name.endsWith(".bak") || it.name == WRAP || it.name.startsWith(AUDIO_INDEX_DB)
    }) { "录音密钥不可用，原文件已保留" }
    return (ks.getKey("tacit.audio.v1", null) as? SecretKey) ?: KeyGenerator.getInstance(
        KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
        init(KeyGenParameterSpec.Builder("tacit.audio.v1", KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build())
    }.generateKey()
}

private class AudioUnlinkFailure(cause: IOException) : IllegalStateException("Audio cleanup failed", cause)

// File.exists() also returns false for EACCES. A failed lookup cannot count as erasure.
internal fun unlinkAudioFile(file: File) {
    try {
        Files.deleteIfExists(file.toPath())
    } catch (e: IOException) {
        throw AudioUnlinkFailure(e)
    }
}

internal fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
internal fun JSONArray.vector(): FloatArray = FloatArray(length()) { getDouble(it).toFloat() }
internal const val META = ".meta.enc"
private const val SPEAKER = ".speaker.enc"
private const val CLEAR_FILES = "pendingAudioClear"
private const val CLEAR_GAPS = "pendingAudioClearGaps"
private const val CLEAR_REFS = "pendingAudioClearRefs"
private const val CLEAR_BEFORE = "pendingAudioClearBefore"
private const val EXPIRED_FILES = "pendingExpiredAudio"
private const val DELETE_SCENE = "pendingAudioDeletionScene"
private const val DELETE_CLIPS = "pendingAudioDeletionClips"
private const val DELETE_PREFIXES = "pendingAudioDeletionPrefixes"
private fun String.audioBaseName() = removeSuffix(".bak").removeSuffix(".new")
private fun String.isAudioItem() = '/' !in this && (endsWith(".pcm.enc") || endsWith(META) || endsWith(SPEAKER))
private fun JSONObject.clearFiles() = storedIds(CLEAR_FILES)
// Bound each encrypted state entry to fit an Android CursorWindow, even for a large selection.
private fun JSONObject.storePages(key: String, entries: Collection<*>) {
    val parts = entries.chunked(1024)
    put(key, parts.size)
    parts.forEachIndexed { i, values -> put("$key.$i", JSONArray(values)) }
}
private fun JSONObject.removePages(key: String) {
    repeat(getInt(key)) { remove("$key.$it") }
    remove(key)
}
private inline fun JSONObject.forEachPage(key: String, visit: (JSONArray) -> Unit) {
    val pages = getInt(key)
    check(pages >= 0)
    repeat(pages) { visit(getJSONArray("$key.$it")) }
}
private fun JSONObject.storedIds(key: String): Set<String> {
    if (!has(key)) return emptySet()
    return buildSet {
        forEachPage(key) { part ->
            for (j in 0 until part.length()) add(part.getString(j))
        }
    }
}
private const val WRAP = "data-key.wrap"
private val INDEX_ARRAYS = setOf("clips", "speakers", "transcripts", "conversations")
/** Set in the migrated database until the legacy files it replaced are deleted. */
private const val LEGACY_FILES = "_legacyFiles"
private const val MIGRATION_BATCH = 500
/** Consecutive failures of one app version before the migration waits for the next day. */
private const val MIGRATION_ATTEMPTS = 3
private const val MIGRATION_FAILURES = "audio-index-migration.json"

/** A test stops a migration with this, as if power were lost at that step. */
internal class AudioIndexMigrationStopped(step: String) : RuntimeException(step)

internal fun fsyncDirectory(directory: File) {
    val fd = android.system.Os.open(directory.path, android.system.OsConstants.O_RDONLY, 0)
    try { android.system.Os.fsync(fd) } finally { android.system.Os.close(fd) }
}
private val KEY_CREATION = Any()
internal val clipIdPattern = Regex("[a-f0-9-]{36}")

internal class CorruptAudioFile(cause: Throwable? = null) : IllegalArgumentException("Invalid encrypted audio", cause)

private fun itemNames(files: Array<File>, suffix: String) = files.asSequence()
    .map { it.name.removeSuffix(".bak") }.filter { it.endsWith(suffix) }.distinct()

internal fun readAudioItems(files: Array<File>, suffix: String, read: (File) -> ByteArray?,
    onCorrupt: (String, Exception) -> Unit): List<JSONObject> {
    val dir = files.firstOrNull()?.parentFile ?: return emptyList()
    return itemNames(files, suffix).mapNotNull { name ->
        val id = name.removeSuffix(suffix)
        try {
            val plain = read(File(dir, name)) ?: return@mapNotNull null
            try {
                JSONObject(String(plain, Charsets.UTF_8)).also { item ->
                    if (item.audioClipId() != id) throw CorruptAudioFile()
                    if (suffix == META) validateClipMetadata(item)
                }
            } finally { plain.fill(0) }
        } catch (error: CorruptAudioFile) {
            onCorrupt(id, error)
            null
        } catch (error: JSONException) {
            onCorrupt(id, error)
            null
        }
    }.toList()
}

private fun validateClipMetadata(clip: JSONObject) {
    if (!clipIdPattern.matches(clip.audioClipId())) throw CorruptAudioFile()
    clip.getLong("start")
    val samples = clip.getInt("samples")
    if (samples !in 1..(31 * SAMPLE_RATE)) throw CorruptAudioFile()
    clip.getBoolean("analyzed")
    clip.audioContinuation("previousAudio")
    if (clip.has("operationScope")) {
        clip.getString("operationScope")
        clip.getLong("capturedAt")
    }
    for (row in clip.getJSONArray("utterances").objects()) {
        row.getString("speaker")
        val start = row.getInt("start")
        if (start !in 0 until samples || row.getInt("length") !in 1..(samples - start)) throw CorruptAudioFile()
        row.audioContinuation()
    }
}

internal fun unindexedAudioFiles(files: Array<File>, retained: Set<String>): List<File> {
    // A committed metadata file is evidence of a real recording, even if it cannot be decoded.
    val indexed = retained + itemNames(files, META).map { it.removeSuffix(META) }.toSet()
    return files.filter {
        val id = it.name.substringBefore(".pcm.enc", "").ifEmpty { it.name.substringBefore(META, "") }
        id.isNotEmpty() && id !in indexed
    }
}

private fun logCorruptAudioItem(id: String, error: Exception) {
    Log.w("TacitAudio", "Unreadable audio metadata for item $id: ${error.javaClass.simpleName}")
}

/** Vectors are stored as base64 little-endian float32: about a quarter of the decimal JSON size and no float formatting. */
internal fun JSONObject.putVector(name: String, vector: FloatArray): JSONObject {
    val bytes = ByteBuffer.allocate(vector.size * 4).order(ByteOrder.LITTLE_ENDIAN)
    vector.forEach { bytes.putFloat(it) }
    return put(name, java.util.Base64.getEncoder().encodeToString(bytes.array()))
}
/** Reads either the compact form or the legacy decimal JSON array. */
internal fun JSONObject.vectorOrNull(name: String): FloatArray? = when (val value = opt(name)) {
    is JSONArray -> value.vector()
    is String -> {
        val buf = ByteBuffer.wrap(java.util.Base64.getDecoder().decode(value)).order(ByteOrder.LITTLE_ENDIAN)
        FloatArray(buf.remaining() / 4) { buf.float }
    }
    else -> null
}
internal fun JSONObject.vectorAt(name: String): FloatArray = requireNotNull(vectorOrNull(name)) { "Missing vector $name" }
