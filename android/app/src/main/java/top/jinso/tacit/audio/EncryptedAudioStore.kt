package top.jinso.tacit.audio

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Log
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyStore
import java.util.TreeSet
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.BadPaddingException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.data.atomicCopyPaths
import top.jinso.tacit.data.reclaimFiles
import top.jinso.tacit.data.storedBytes

/**
 * Both PCM and the metadata/voiceprint index are authenticated ciphertext before disk I/O.
 *
 * Files are version 2: AES-256-GCM under a random data key, which is itself wrapped by the Keystore key
 * in `data-key.wrap`. One Keystore operation per process instead of one per file: decrypting ~1900 item
 * files through Keystore took ~24 s on a real phone and held [AudioRuntime.lock] the whole time
 * (2026-11-23). Version 1 files (Keystore key directly) still read; small item files are rewritten as
 * version 2 when the index loads, PCM keeps its version until retention deletes it.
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
    fun transcript(recordId: String): JSONObject? = transcripts().firstOrNull { it.getString("recordId") == recordId }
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
    fun exists(id: String): Boolean
    fun pcm(id: String): FloatArray
    fun discard(clipId: String)
    fun prune(days: Int)
    fun save(vararg clips: JSONObject)
    /** Persists conversations, transcripts and "me" as they are in memory, plus the listed clips and voices. */
    fun commit(clips: Collection<JSONObject> = emptyList(), speakers: Collection<JSONObject> = emptyList())
    fun saveClip(clip: JSONObject)
    fun saveSpeakers(speakers: Collection<JSONObject>)
    fun deleteConversationAudio(conversationId: String): DeleteConversationAudioResult
}

/** The file operations used by explicit record deletion, under the runtime audio lock. */
internal interface AudioErasureStore : AudioStore {
    fun silenceSamples(id: String, ranges: List<IntRange>): Boolean
    fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean, removeTranscript: (JSONObject) -> Boolean)
}

internal class EncryptedAudioStore @androidx.annotation.VisibleForTesting constructor(
    private val dir: File,
    private val openKeystoreKey: (File) -> SecretKey,
    private val beforeRemoveClip: (String) -> Unit = {},
    /** False until the one-time local audio upgrade finished: voices are never dropped before "me" is in place. */
    private val voiceSweepAllowed: () -> Boolean = { true },
) : AudioErasureStore {
    constructor(
        context: Context,
        beforeRemoveClip: (String) -> Unit = {},
        voiceSweepAllowed: () -> Boolean = { true },
    ) : this(File(context.noBackupFilesDir, "audio"), ::openAudioKeystoreKey, beforeRemoveClip, voiceSweepAllowed)

    init { dir.mkdirs() }
    private val keystoreKey: SecretKey by lazy { openKeystoreKey(dir) }
    private val dataKey: SecretKey by lazy {
        val wrapped = File(dir, WRAP)
        // Only the main process opens audio stores (the :qnn process runs inference on PCM it is handed), so
        // an in-process lock is enough to mint exactly one key. Android forbids link() in app data.
        synchronized(KEY_CREATION) {
            if (!wrapped.isFile) {
                // A store with version 2 files but no wrapped key cannot decrypt them; never mint a replacement.
                check(dir.listFiles().orEmpty().none { (it.name.endsWith(".enc") || it.name.endsWith(".bak")) && version(it) == 2 }) {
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
    private val cutGate = SegmentGate.forDirectory(dir)
    private val indexLoadLock = cutGate
    private var cutEpoch = cutGate.epoch

    private fun checkReadable(id: String? = null) {
        check(!cutGate.unknown && id !in cutGate.ids) { "Audio replacement pending" }
        if (cutEpoch != cutGate.epoch) synchronized(indexLoadLock) {
            loaded = null
            preparedIndex = null
            cutEpoch = cutGate.epoch
        }
    }

    internal fun <T> segmentExclusive(action: () -> T): T = synchronized(indexLoadLock) { action() }

    internal fun segmentFence(ids: List<String>, blocked: Boolean) {
        cutGate.fence(if (blocked) ids.toSet() else emptySet())
        if (blocked) ids.forEach(beforeRemoveClip)
        loaded = null
        preparedIndex = null
    }
    @Volatile private var loaded: JSONObject? = null
    private var preparedIndex: Pair<JSONObject, Long>? = null
    private val unreadableClipIds = mutableSetOf<String>()
    /**
     * In memory the index keeps every clip under "clips" and every voice under "speakers". On disk only
     * conversations and transcripts live in index.enc; each clip is `<id>.meta.enc` and each voice is
     * `<id>.speaker.enc`, so a save costs the same no matter how long recording has run.
     */
    private val index: JSONObject get() {
        checkReadable()
        loaded?.let { return it }
        val (head, loadMs) = synchronized(indexLoadLock) {
            val prepared = preparedIndex ?: readIndex()
            loaded = prepared.first
            preparedIndex = null
            prepared
        }
        val voices = head.getJSONArray("speakers").length()
        val dropped = dropUnusedSpeakers()
        loadStats = "voices=$voices loadMs=$loadMs dropped=$dropped"
        return head
    }

    /** Read and decrypt the cold files before taking the runtime lock. The first locked user adopts the index. */
    fun preloadIndex() {
        if (loaded != null) return
        synchronized(indexLoadLock) {
            if (loaded == null && preparedIndex == null) preparedIndex = readIndex()
        }
    }

    /**
     * The published transcript rows from index.enc alone, without the runtime or index lock. Each clip's metadata
     * lives in its own file, and decrypting all of them took ~6 s on a phone with 60 days kept (2026-12-14); a
     * first screen only needs which records belong to which conversation. Null once the full index is in memory,
     * while a segment cut is unresolved, or when this file alone cannot answer (old layout, unreadable).
     */
    fun transcriptsBeforeIndex(): List<JSONObject>? {
        if (loaded != null || cutGate.unknown) return null
        if (!indexFile.exists() && !File(dir, "index.enc.bak").exists()) return emptyList()
        val head = try {
            val plain = read(indexFile)
            try { JSONObject(String(plain, Charsets.UTF_8)) } finally { plain.fill(0) }
        } catch (_: Exception) { return null }
        if (head.has("clips") || head.has("speakers")) return null
        val hidden = cutGate.ids
        return head.optJSONArray("transcripts")?.objects().orEmpty().filterNot { it.optString("clipId") in hidden }
    }

    private fun readIndex(): Pair<JSONObject, Long> {
        checkReadable()
        val started = System.nanoTime()
        val head = load()
        return head to (System.nanoTime() - started) / 1_000_000
    }

    /** Debug numbers for the last index load: voices read, time spent decrypting, voices then deleted. */
    @Volatile var loadStats: String? = null
        private set
    private var voicesSweptAt = 0L
    private fun load(): JSONObject {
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
            if (!exists(id)) continue
            // Keep even invalid clip metadata identifiable by file ID. Item loading will report and skip it.
            try { compactClip(clip) } catch (_: JSONException) { } catch (_: IllegalArgumentException) { }
            writeItem(META, clip)
        }
        legacySpeakers?.forEachIndexed { n, it -> compactVector(it); if (!it.has("order")) it.put("order", n); writeItem(SPEAKER, it) }
        if (legacyClips != null || legacySpeakers != null) writeHead(head)
        unreadableClipIds.clear()
        val clips = items(META) { unreadableClipIds += it }.filter { clip ->
            if (clip.audioClipId() in cutGate.ids) return@filter false
            exists(clip.getString("id")).also { if (!it) removeMeta(clip.getString("id")) }
        }.sortedBy { it.getLong("start") }
        // Restore in memory only. The next ordinary metadata save will persist the new interval.
        val now = System.currentTimeMillis()
        clips.forEach { it.recoverAudioTiming(now) }
        // Orphans only come from a crash between writes, so one scan per load (plus sweep()) is enough.
        removeUnindexedPcm(clips.map { it.getString("id") }.toSet())
        val speakers = items(SPEAKER).sortedWith(compareBy({ it.optLong("order") }, { it.getString("id") }))
        return head.put("clips", JSONArray(clips)).put("speakers", JSONArray(speakers))
    }
    private fun items(suffix: String, onCorrupt: (String) -> Unit = {}): List<JSONObject> =
        readAudioItems(checkNotNull(dir.listFiles()).filterNot { it.name.substringBefore('.') in cutGate.ids }.toTypedArray(), suffix, { read(it, migrate = true) }) { id, error ->
            onCorrupt(id)
            logCorruptAudioItem(id, error)
        }
    /** Persists the head plus the listed clips. Clips that did not change are never rewritten. */
    override fun save(vararg clips: JSONObject) = commit(clips.toList())
    override fun commit(clips: Collection<JSONObject>, speakers: Collection<JSONObject>) {
        writeHead(index)
        clips.forEach { writeItem(META, it) }
        saveSpeakers(speakers)
    }
    override fun saveClip(clip: JSONObject) = writeItem(META, clip)
    override fun saveSpeakers(speakers: Collection<JSONObject>) = speakers.forEach { writeItem(SPEAKER, it) }
    private fun writeHead(source: JSONObject) {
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
        try { write(indexFile, plain) } finally { plain.fill(0) }
    }
    private fun writeItem(suffix: String, item: JSONObject) {
        checkReadable(item.getString("id"))
        val plain = item.toString().toByteArray(Charsets.UTF_8)
        try { write(itemFile(item.getString("id"), suffix), plain) } finally { plain.fill(0) }
    }
    private fun compactClip(clip: JSONObject) = clip.optJSONArray("utterances")?.objects()?.forEach(::compactVector)
    private fun compactVector(row: JSONObject) { row.vectorOrNull("vector")?.let { row.putVector("vector", it) } }
    override fun clips(): List<JSONObject> = index.getJSONArray("clips").objects()
    override fun speakers(): List<JSONObject> = index.getJSONArray("speakers").objects()
    override fun addSpeaker(speaker: JSONObject) { index.getJSONArray("speakers").put(speaker) }
    override fun transcripts(): List<JSONObject> = index.optJSONArray("transcripts")?.objects().orEmpty()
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
        initialStage: AudioStage? = null, firstFrame: Long? = null): String {
        require(samples.isNotEmpty() && samples.size <= SAMPLE_RATE * AUDIO_CLIP_SECONDS)
        // Load first: the load-time orphan scan must never see this PCM before its metadata exists.
        val clips = index.getJSONArray("clips")
        checkReadable(id)
        check(!exists(id)) { "Audio clip already exists" }
        val bytes = ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        samples.forEach { bytes.putShort(it) }
        try { write(file(id), bytes.array()) } finally { bytes.array().fill(0) }
        val clip = JSONObject().put("id", id).put("start", start)
            .put("samples", samples.size).put("analyzed", false).put("utterances", JSONArray())
        if (firstFrame != null) clip.put("cutFirst", firstFrame)
        if (captureRun != null) clip.put("captureRun", captureRun)
        if (captureElapsed != null) clip.put("captureElapsed", captureElapsed)
        val capturedAt = System.currentTimeMillis()
        initialStage?.let { clip.startAudioTiming(it, capturedAt) }
        if (operationScope != null) clip.put("operationScope", operationScope)
            .put("capturedAt", capturedAt)
        clips.put(clip)
        writeItem(META, clip)
        return id
    }
    /** A microphone clip without any voice has nothing to keep; remove its audio and metadata right away. */
    override fun discard(clipId: String) = erase(setOf(clipId), { false }, { false })
    override fun pcm(id: String): FloatArray {
        checkReadable(id)
        val bytes = read(file(id))
        try {
            if (bytes.isEmpty() || bytes.size > SAMPLE_RATE * 31 * 2 || bytes.size % 2 != 0) {
                throw CorruptAudioFile()
            }
            val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            return FloatArray(bytes.size / 2) { buf.short / 32768f }
        } finally { bytes.fill(0) }
    }
    override fun exists(id: String) = !cutGate.unknown && id !in cutGate.ids && file(id).isFile

    /** Read the committed files directly. Normal index loading also migrates files and sweeps orphans. */
    private fun publishedClipIds(protection: AudioCleanupProtection,
        hasLocalRecord: (String, String) -> Boolean): Set<String> {
        val head = readCleanupJson(indexFile) ?: return emptySet()
        val transcripts = head.optJSONArray("transcripts")?.objects().orEmpty().groupBy { it.getString("clipId") }
        val clips = readAudioItems(checkNotNull(dir.listFiles()), META, ::readCleanupFile, ::logCorruptAudioItem)
            .associateBy { it.audioClipId() }.toMutableMap()
        // The normal migration prefers the legacy head if the migration was interrupted.
        head.optJSONArray("clips")?.objects()?.forEach { clips[it.getString("id")] = it }
        val published = clips.values.filter { clip ->
            clip.audioClipId() !in cutGate.ids && !protection.blocks(clip) && publishedAudioClip(clip, transcripts[clip.getString("id")].orEmpty(), hasLocalRecord)
        }.mapTo(HashSet()) { it.getString("id") }
        for (clip in clips.values) {
            val ownerId = clip.audioContinuation("previousAudio")?.clipId ?: continue
            if (ownerId in published && clip.getBoolean("analyzed") && clip.getJSONArray("utterances").length() == 0 &&
                !protection.blocks(clip) && clip.continuationOwner(clips) != null) {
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
            beforeRemoveClip(id)
            val audio = reclaimFiles(atomicCopyPaths(file(id)))
            bytes += audio.bytes
            if (audio.incomplete) {
                incomplete = true
                continue
            }
            removed += id
            val metadata = reclaimFiles(atomicCopyPaths(itemFile(id, META)))
            bytes += metadata.bytes
            incomplete = incomplete || metadata.incomplete
        }
        (loaded ?: preparedIndex?.first)?.let { index ->
            if (removed.isNotEmpty()) index.put("clips", JSONArray(index.getJSONArray("clips").objects()
                .filterNot { it.getString("id") in removed }))
        }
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
        if (encrypted.firstOrNull() == 2.toByte()) check(File(dir, WRAP).isFile)
        return decrypt(file, encrypted, migrate = false)
    }

    /** Cheap enough for every query: only touches the files of clips that just expired. */
    override fun prune(days: Int) = prune(days, System.currentTimeMillis())

    fun prune(days: Int, now: Long) {
        // An unfinished legacy import has no committed recording.
        val (drop, keep) = clips().partition { it.optBoolean("pendingImport") || AudioPolicy.expired(it.getLong("start"), now, days) }
        if (drop.isNotEmpty()) {
            // Published text lives in the head, not in retained PCM metadata, so dropping clip files is enough.
            index.put("clips", JSONArray(keep))
            drop.forEach { val id = it.getString("id"); removePcm(id); removeMeta(id) }
        }
        val removedUnreadable = cleanUnreadableClips { AudioPolicy.expired(it, now, days) }
        // Conversations end by time passing, not by an event: look again once per capture gap.
        if (drop.isNotEmpty() || removedUnreadable || now - voicesSweptAt >= AudioPolicy.CONVERSATION_GAP_MS) dropUnusedSpeakers(now)
    }

    /** The committed metadata file's modification time is the fallback when its capture time is unreadable. */
    private fun cleanUnreadableClips(matches: (Long) -> Boolean): Boolean {
        // A time-range cleanup can be the first operation to open the store.
        index
        return unreadableClipIds.removeAll { id ->
            val meta = File(dir, "$id$META")
            val committed = File(meta.path + ".bak").takeIf { it.isFile } ?: meta.takeIf { it.isFile }
            if (committed == null) true
            else if (matches(committed.lastModified())) {
                removeAtomic(File(dir, "$id.pcm.enc"))
                removeAtomic(meta)
                true
            } else false
        }
    }

    /** Deletes PCM and metadata files no clip refers to; scans the whole directory. */
    fun sweep() { removeUnindexedPcm(clips().map { it.getString("id") }.toSet()); dropUnusedSpeakers() }
    /** Deletes voices [unusedVoices] no longer needs; returns how many. Transcripts keep their "对方 N" numbers. */
    private fun dropUnusedSpeakers(now: Long = System.currentTimeMillis()): Int {
        // A skipped clip may still refer to otherwise unreferenced voices.
        if (cutGate.ids.isNotEmpty() || unreadableClipIds.isNotEmpty() || !voiceSweepAllowed()) return 0
        voicesSweptAt = now
        val drop = unusedVoices(speakers(), clips(), localVoiceprint(), now)
        if (drop.isEmpty()) return 0
        val gone = drop.mapTo(HashSet()) { it.getString("id") }
        removeSpeakers(gone)
        return gone.size
    }

    /** Forgets these voices in memory and on disk. Transcripts keep the labels they were written with. */
    internal fun removeSpeakers(ids: Set<String>) {
        index.put("speakers", JSONArray(speakers().filter { it.getString("id") !in ids }))
        ids.forEach { removeAtomic(itemFile(it, SPEAKER)) }
    }
    fun deleteRecord(recordId: String, matchRef: (String) -> Boolean = { false }) {
        eraseRecord(recordId, matchRef)
        dropUnusedSpeakers()
    }

    fun deleteBetween(from: Long, until: Long) {
        // A whole-file cleanup can remove even PCM that cannot be opened to scrub a continuation.
        cleanUnreadableClips { it >= from && it < until }
        erasePeriod(from, until)
        dropUnusedSpeakers()
    }

    /**
     * Only what the authenticated computer explicitly asked for: recordings started before [before] and the
     * conversations in [refs]. Never applies a retention period; running it again gives the same result.
     */
    fun applyExplicitCleanup(before: Long?, refs: Set<String>, wireRef: (String) -> String) {
        if (before == null && refs.isEmpty()) return
        if (before != null) cleanUnreadableClips { it < before }
        eraseRemoteRecords(refs, wireRef)
        if (before != null) {
            erase(clips().filter { it.getLong("start") < before }.mapTo(HashSet()) { it.audioClipId() }, { false }, { false })
        }
        sweep()
    }

    /** Overwrite only the selected PCM bytes, preserving exact sample positions and the file's length. */
    override fun silenceSamples(id: String, ranges: List<IntRange>): Boolean {
        checkReadable(id)
        val target = file(id)
        val bytes = read(target)
        try {
            silencePcm(bytes, ranges)
            write(target, bytes)
            return bytes.all { it == 0.toByte() }
        } finally { bytes.fill(0) }
    }

    // Only the isolated cut writer may bypass the ordinary index (loading it can migrate or sweep files).
    internal fun segmentFiles(probe: (String) -> Unit = {}) = SegmentDeleteFiles(
        dir, { name, plain -> sealWith(dataKey, 2, name, plain) },
        { file -> EncryptedAudioStore(dir, openKeystoreKey).decrypt(file, file.readBytes(), migrate = false) },
        probe,
    )

    private fun removeUnindexedPcm(retained: Set<String>) {
        unindexedAudioFiles(checkNotNull(dir.listFiles()), retained + cutGate.ids)
            .forEach { check(it.delete()) { "Audio cleanup failed" } }
    }

    /** Removes retained untranscribed clips of a conversation; never deletes published transcripts. */
    override fun deleteConversationAudio(conversationId: String): DeleteConversationAudioResult =
        eraseConversationAudio(conversationId).also {
            if (it == DeleteConversationAudioResult.DELETED) dropUnusedSpeakers()
        }

    override fun erase(
        clipIds: Set<String>,
        removeConversation: (JSONObject) -> Boolean,
        removeTranscript: (JSONObject) -> Boolean,
    ) {
        val previous = index
        val retainedText = transcripts().filterNot(removeTranscript)
        val existingConversations = previous.optJSONArray("conversations")?.objects()
        val retainedConversations = existingConversations?.filterNot(removeConversation)
        val conversationsChanged = existingConversations != null && retainedConversations != null &&
            retainedConversations.size != existingConversations.size
        if (clipIds.isEmpty() && retainedText.size == transcripts().size && !conversationsChanged) return
        clipIds.forEach(::removePcm)
        // Keep the index's IDs available for retry if any file cleanup fails.
        clipIds.forEach(::removeMeta)
        // Only top-level arrays are replaced, so a shallow copy is enough to roll back on a failed write.
        val names = previous.keys().asSequence().toList().toTypedArray()
        val updated = JSONObject(previous, names)
            .put("clips", JSONArray(clips().filterNot { it.getString("id") in clipIds }))
            .put("transcripts", JSONArray(retainedText))
        if (retainedConversations != null) updated.put("conversations", JSONArray(retainedConversations))
        loaded = updated
        try { writeHead(index) } catch (error: Exception) {
            loaded = previous
            throw error
        }
    }

    private fun removePcm(id: String) {
        // The player may already hold decoded samples, even if the request has not started playing yet.
        beforeRemoveClip(id)
        removeAtomic(file(id))
    }
    private fun removeMeta(id: String) = removeAtomic(itemFile(id, META))
    internal fun removeAtomic(target: File) {
        checkReadable(target.name.substringBefore('.'))
        listOf(target, File(target.path + ".bak"), File(target.path + ".new")).forEach {
            if (it.exists()) check(it.delete()) { "Audio cleanup failed" }
        }
    }
    fun clear() {
        check(cutGate.ids.isEmpty())
        // Save durable text/labels first; failed PCM deletion must not erase already saved History metadata.
        val text = JSONArray(transcripts())
        val groups = index.optJSONArray("conversations") ?: JSONArray()
        // "Me" goes with the voices, and no later pairing, replayed receipt or sync may bring a seed back.
        loaded = JSONObject().put("clips", JSONArray()).put("speakers", JSONArray())
            .put("transcripts", text).put("conversations", groups)
            .put(LOCAL_VOICE, JSONObject().put("seed", "settled"))
        save()
        dir.listFiles()?.filter { f -> listOf(".pcm.enc", META, SPEAKER).any { f.name.endsWith(it) || f.name.endsWith("$it.bak") } }
            ?.forEach { check(it.delete()) { "Audio cleanup failed" } }
        unreadableClipIds.clear()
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
    /** Writes an encrypted file exactly as the store does; only for migration tests that need a layout-1 index. */
    @androidx.annotation.VisibleForTesting
    internal fun writeLegacyIndex(plain: ByteArray) { loaded = null; preparedIndex = null; write(indexFile, plain) }
    /** Writes the legacy Keystore-encrypted layout; only for tests that need version 1 files on disk. */
    @androidx.annotation.VisibleForTesting
    internal fun writeVersion1(name: String, plain: ByteArray) { loaded = null; preparedIndex = null; atomicWrite(File(dir, name), sealWith(keystoreKey, 1, name, plain)) }
    @androidx.annotation.VisibleForTesting
    internal fun versionOf(name: String) = version(File(dir, name))
    private fun write(file: File, plain: ByteArray) = atomicWrite(file, sealWith(dataKey, 2, file.name, plain))
    private fun atomicWrite(file: File, sealed: ByteArray) {
        val atomic = AtomicFile(file)
        val stream = atomic.startWrite()
        try { stream.write(sealed); atomic.finishWrite(stream) } catch (e: Exception) { atomic.failWrite(stream); throw e }
    }
    private fun read(file: File, migrate: Boolean = false): ByteArray =
        decrypt(file, AtomicFile(file).readFully(), migrate)

    private fun decrypt(file: File, all: ByteArray, migrate: Boolean): ByteArray =
        when (all.firstOrNull()) {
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
        if (all.size < 29) throw CorruptAudioFile()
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
        require(all.size >= 29 && all[0] == version.toByte()) { "Invalid encrypted audio" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, all.copyOfRange(1, 13)))
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(all, 13, all.size - 13)
    }
}

private fun openAudioKeystoreKey(dir: File): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    check(ks.containsAlias("tacit.audio.v1") || dir.listFiles().orEmpty().none { it.name.endsWith(".enc") || it.name.endsWith(".bak") || it.name == WRAP }) { "录音密钥不可用，原文件已保留" }
    return (ks.getKey("tacit.audio.v1", null) as? SecretKey) ?: KeyGenerator.getInstance(
        KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
        init(KeyGenParameterSpec.Builder("tacit.audio.v1", KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build())
    }.generateKey()
}
internal fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
internal fun JSONArray.vector(): FloatArray = FloatArray(length()) { getDouble(it).toFloat() }
internal const val META = ".meta.enc"
private const val SPEAKER = ".speaker.enc"
private const val WRAP = "data-key.wrap"
private val KEY_CREATION = Any()
private val clipIdPattern = Regex("[a-f0-9-]{36}")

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
