package top.jinso.tacit.audio

import android.util.Log
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Semaphore
import org.json.JSONObject

private const val BLOCK = SAMPLE_RATE * AUDIO_CLIP_SECONDS
private const val MAX_HEADER = 1024
private const val TRIM_STAGE = ".new"
private const val STOP_STAGE = ".stop"
private val replacementStages = listOf(TRIM_STAGE, STOP_STAGE)

/** A random future clip ID. No recording times or session IDs in directory entries. */
internal data class DailyBlock(
    val start: Long, val run: String, val firstFrame: Long, val session: String, val scope: String?,
    val id: String = UUID.randomUUID().toString(), val captureStamp: String? = null,
    val reviewQuietReplies: Boolean = true,
    val keepInterview: Boolean = false,
)

/**
 * Only the checked part of a live daily block. Each append authenticates both the file and the
 * next sample offset. A torn append can neither invalidate a preceding record nor make a hole
 * sound continuous. The OS retains completed writes on package replacement/process death.
 * No per-second fsync, wakeup, or promise of surviving power loss.
 *
 * Called under AudioRuntime.lock. One writer per id, never reopened for writing after restart.
 */
internal class DailyAudioJournal(
    private val dir: File,
    private val seal: (String, ByteArray) -> ByteArray,
    private val open: (String, ByteArray) -> ByteArray,
    private val correctionsSaved: () -> Boolean,
    private val heldDrafts: () -> Set<String>,
    private val recordDiscard: (String) -> Unit,
) {
    private var oldest = Long.MIN_VALUE
    private var interrupted: MutableSet<File>? = null
    private var listingFailed = false
    private val retirements = mutableSetOf<String>()
    private val correcting = mutableSetOf<String>()
    private var expiryBlocked = false
    val cleanupPending get() = expiryBlocked || retirements.isNotEmpty() || correcting.isNotEmpty()
    // The late-write fence can advance even when a deletion fails. Bind appends to the
    // header actually committed for this writer, not to the requested deletion boundary.
    private data class Written(val header: DailyBlock, val samples: Int, val stopped: Boolean = false)
    private val written = mutableMapOf<String, Written>()

    private fun file(id: String): File {
        require(id.matches(clipIdPattern))
        return File(dir, "$id.enc")
    }
    // The journal directory itself can be read-only. Like the encrypted block's
    // filename, this empty sibling marker contains only its random future clip ID.
    private fun discarded(id: String) = File(dir.parentFile, "$id.daily-discard")
    private fun binding(id: String, offset: Int) = "daily-v1/$id/$offset"

    private fun encode(block: DailyBlock, offset: Int, pcm: ShortArray): ByteArray {
        require(offset >= 0 && pcm.size in 1..(BLOCK - offset))
        val header = if (offset == 0) JSONObject().put("start", block.start).put("run", block.run)
            .put("frame", block.firstFrame).put("session", block.session).put("scope", block.scope)
            .put(CAPTURE_DURING_ERASURE, block.captureStamp).apply { if (block.reviewQuietReplies) put(REVIEW_QUIET, true) }
            .apply { if (block.keepInterview) put("keepInterview", true) }
            .toString().encodeToByteArray() else null
        val bytes = ByteBuffer.allocate(pcm.size * 2 + if (header == null) 0 else 4 + header.size)
            .order(ByteOrder.LITTLE_ENDIAN)
        val encrypted = try {
            if (header != null) bytes.putInt(header.size).put(header)
            bytes.asShortBuffer().put(pcm)
            seal(binding(block.id, offset), bytes.array())
        } finally { bytes.array().fill(0) }
        return ByteBuffer.allocate(4 + encrypted.size).putInt(encrypted.size).put(encrypted).array()
    }

    fun append(block: DailyBlock, offset: Int, pcm: ShortArray) {
        // If startup couldn't take a snapshot, don't mix new files into a future retry.
        check(!listingFailed)
        val frame = encode(block, offset, pcm)
        val target = file(block.id)
        if (offset == 0) {
            check(dir.isDirectory || dir.mkdir())
            check(target.createNewFile())
            oldest = minOf(oldest, block.start)
        } else check(target.isFile)
        FileOutputStream(target, true).use { it.write(frame) }
        if (offset == 0) written[block.id] = Written(block, pcm.size)
        else written[block.id]?.let { written[block.id] = it.copy(samples = offset + pcm.size) }
    }

    private fun DailyBlock.skipping(count: Int) =
        copy(start = start + count * 1000L / SAMPLE_RATE, firstFrame = firstFrame + count)

    /** [offset] is measured from the microphone block. The journal starts at the first retained sample. */
    fun appendRetained(block: DailyBlock, offset: Int, part: ShortArray, skip: Int) {
        if (offset + part.size <= skip) return
        val previous = written[block.id]
        if (previous != null) {
            val removed = previous.header.firstFrame - block.firstFrame
            check(removed in 0L..skip.toLong())
            val end = removed.toInt() + previous.samples
            if (offset > skip) {
                check(offset == end)
                return append(block, previous.samples, part)
            }
            // The unlink failed, but the entire previous checkpoint belongs to the deletion.
            // Replace it atomically when the first retained samples arrive, including an exact cut.
            check(end <= skip)
        }
        check(offset <= skip)
        val rest = if (offset == skip) part else part.copyOfRange(skip - offset, part.size)
        try {
            val retained = block.skipping(skip)
            if (previous == null) append(retained, 0, rest) else replace(retained, rest)
        } finally { if (rest !== part) rest.fill(0) }
    }

    /** A failed trim can leave the microphone ahead of its journal. The complete retained
     * block is available at stop, even when the preceding replacement never finished. */
    fun prepareStop(id: String, firstFrame: Long, samples: ShortArray) {
        val previous = written[id] ?: return
        val removed = firstFrame - previous.header.firstFrame
        // Checkpoints already queued on the journal worker still need their offset if the
        // primary save fails. They no longer belong to a live input in the settings inventory.
        written[id] = previous.copy(stopped = true)
        if (removed == 0L) return
        check(removed in 1L..BLOCK.toLong())
        try {
            // Use a separate stage: a blocked .new may be the reason the trim failed.
            // A crash before the index commit then has a checked copy with the right origin.
            replace(previous.header.skipping(removed.toInt()), samples, stage = STOP_STAGE)
        } catch (e: Exception) {
            // Journaling is optional. Even a completely unwritable journal must not prevent
            // the independent PCM and index commit, which uses the same final clip ID.
            Log.w("TacitAudio", "Pending stop checkpoint failed: ${e.javaClass.simpleName}")
        }
    }

    /** A live block may have grown since confirmation. Rebind its retained suffix to offset zero.
     * If a stop file outlived an index failure it must agree with the checked journal prefix. */
    fun keepSuffix(id: String, skip: Int, stop: ShortArray?, removeStop: () -> Unit): Boolean {
        val target = file(id)
        val pcm = ShortArray(BLOCK)
        var count = 0
        try {
            val block = read(target) { part ->
                val samples = part.asShortBuffer()
                val size = samples.remaining()
                samples.get(pcm, count, size)
                count += size
            } ?: return false
            if (stop != null) {
                if (stop.size < count || (0 until count).any { pcm[it] != stop[it] }) return false
                // Until the old stop file is gone, the journal must still agree with its prefix
                // on every restart. Secure the extra samples before unlinking their only copy.
                if (stop.size > count) replace(block, stop)
                removeStop()
            }
            val source = stop ?: pcm
            val size = stop?.size ?: count
            if (skip !in 1 until size) return false
            val rest = source.copyOfRange(skip, size)
            try { replace(block.skipping(skip), rest) } finally { rest.fill(0) }
            return true
        } finally { pcm.fill(0) }
    }

    private fun replace(block: DailyBlock, pcm: ShortArray, stage: String = TRIM_STAGE) {
        val target = file(block.id)
        val staged = File(target.path + stage)
        val frame = encode(block, 0, pcm)
        try {
            FileOutputStream(staged).use { it.write(frame); it.fd.sync() }
            check(staged.renameTo(target)) { "Pending audio replacement failed" }
            // Retrying a trim of an interrupted recording must never create a live writer.
            written[block.id]?.let { written[block.id] = it.copy(header = block, samples = pcm.size) }
        } finally { staged.delete() }
    }

    private fun files(): Array<File> = if (dir.isFile || Files.notExists(dir.toPath())) emptyArray() else
        checkNotNull(dir.listFiles { f -> f.name.endsWith(".enc") }) { "Pending audio unreadable" }

    fun remove(id: String) {
        val target = file(id)
        if (!dir.isFile) {
            for (suffix in replacementStages) unlinkAudioFile(File(target.path + suffix))
            unlinkAudioFile(target)
        }
        unlinkAudioFile(discarded(id))
        written.remove(id)
        retirements.remove(id)
        correcting.remove(id)
        interrupted?.remove(target)
    }

    /** Drained the last queued checkpoint, including after a failed ordinary save. */
    fun finishWriting(id: String) { written.remove(id) }

    /** The stop or recovery decision is durable. A leftover copy needs cleanup, not a
     * second publication or an alert saying that the recording was lost. Explicit user
     * deletions still call remove directly and cannot acknowledge an unlink failure. */
    fun retire(id: String) {
        written.remove(id)
        correcting.remove(id)
        interrupted?.remove(file(id))
        try {
            remove(id)
        } catch (e: Exception) {
            retirements += id
            Log.w("TacitAudio", "Pending recording cleanup failed: ${e.javaClass.simpleName}")
        }
    }

    fun retryCleanup(held: Set<String> = heldDrafts()) {
        (retirements - held).forEach(::retire)
        if (correcting.isNotEmpty() && correctionsSaved()) (correcting - held).forEach(::retire)
        if (expiryBlocked && runCatching { files().isEmpty() }.getOrDefault(false)) expiryBlocked = false
    }

    /** An expired or discarded block must never be replayed just because a replacement
     * stage could not be removed. Drop the recoverable file first and track any debris. */
    fun discard(id: String) {
        val target = file(id)
        try {
            if (!dir.isFile) unlinkAudioFile(target)
        } catch (_: IllegalStateException) {
            val marker = discarded(id)
            try {
                check(marker.createNewFile() || marker.isFile)
            } catch (_: Exception) {
                // A full volume can still allow truncating a file we own.
                try {
                    FileOutputStream(target).use { it.fd.sync() }
                } catch (_: java.io.IOException) {
                    // A read-only draft and a failed marker must not let a later
                    // increase in retention make this block playable again.
                    recordDiscard(id)
                }
            }
        } finally { retire(id) }
    }

    /** Include interrupted replacements, even if the original has already gone. */
    fun idsForClear(): Set<String> {
        if (Files.notExists(dir.toPath())) return emptySet()
        return checkNotNull(dir.list()).mapNotNullTo(HashSet()) { name ->
            val base = replacementStages.firstOrNull(name::endsWith)?.let(name::removeSuffix) ?: name
            base.takeIf { it.endsWith(".enc") }?.removeSuffix(".enc")
                ?.also { check(clipIdPattern.matches(it)) }
        }
    }

    /** Live checkpoints alone do not make an empty library look like it has stored recordings. */
    fun hasResidualFiles(): Boolean = idsForClear().any { written[it]?.stopped != false }

    /** Preview and deletion use the same clock, including a torn first record's file-time fallback. */
    fun forEachBlock(expiry: Boolean = false, visit: (id: String, start: Long, samples: Int) -> Unit) {
        val drafts = try { files() } catch (e: Exception) {
            if (!expiry) throw e
            expiryBlocked = true
            logFailure(e)
            return
        }
        for (file in drafts) {
            var size = 0
            try {
                val block = read(file) { size += it.remaining() / 2 }
                visit(file.nameWithoutExtension, block?.start ?: file.lastModified(), size)
            } catch (e: Exception) {
                if (!expiry) throw e
                expiryBlocked = true
                logFailure(e)
            }
        }
    }

    fun removeBefore(until: Long, expiry: Boolean, matches: (id: String, start: Long, samples: Int) -> Boolean) {
        if (oldest >= until) return
        var earliest = Long.MAX_VALUE
        if (expiry) expiryBlocked = false
        forEachBlock(expiry) { id, start, size ->
            if (start < until && matches(id, start, size)) {
                if (expiry) discard(id) else remove(id)
                if (id !in retirements) return@forEachBlock
            }
            // A best-effort expiry cannot move an unsatisfied file past the next
            // explicit deletion's clock. That deletion must still verify the unlink.
            earliest = minOf(earliest, start)
        }
        oldest = if (expiryBlocked) Long.MIN_VALUE else earliest
    }

    private fun readChecked(file: File, buffer: ShortArray, use: (DailyBlock, ShortArray) -> Boolean): Boolean {
        var size = 0
        try {
            val block = read(file) { part ->
                val samples = part.asShortBuffer()
                val count = samples.remaining()
                samples.get(buffer, size, count)
                size += count
            } ?: return false
            val pcm = buffer.copyOf(size)
            return try { use(block, pcm) } finally { pcm.fill(0) }
        } finally { buffer.fill(0, 0, size) }
    }

    /** A shared file can lose its final PCM while the deletion is waiting for retry.
     * Never publish or discard the only copy until the confirmed boundary is applied. */
    fun readForDeletion(id: String, use: (DailyBlock, ShortArray) -> Unit) {
        val target = file(id)
        if (Files.notExists(target.toPath()) || discarded(id).isFile) return
        check(readChecked(target, ShortArray(BLOCK)) { block, samples ->
            use(block, samples)
            true
        })
    }

    /** Snapshot once. A later retry must never publish the recorder's current, still growing block. */
    fun recover(commit: (DailyBlock, ShortArray) -> Boolean): Boolean {
        val pending = interrupted ?: try {
            files().toMutableSet().also { drafts ->
                // A discarded block may have left only a replacement stage at shutdown.
                for (id in idsForClear()) if (file(id) !in drafts && id !in written) retirements += id
                interrupted = drafts
                listingFailed = false
            }
        } catch (e: Exception) {
            listingFailed = true
            logFailure(e)
            return false
        }
        // Index access can fail independently of listing. Snapshot first, so retrying
        // after the key becomes available can never include a new, still growing draft.
        if (pending.isEmpty() && !cleanupPending) return true
        val held = try { heldDrafts() } catch (e: Exception) {
            logFailure(e)
            return false
        }
        retryCleanup(held)
        if (pending.isEmpty()) return true
        val buffer = ShortArray(BLOCK)
        for (file in pending.toList()) {
            try {
                val id = file.nameWithoutExtension
                if (id in held) {
                    pending.remove(file)
                    continue
                }
                if (id in retirements || discarded(id).isFile) {
                    retire(id)
                    continue
                }
                val saved = readChecked(file, buffer) { block, pcm ->
                    keepDailyBlock(pcm.size, block.firstFrame, block.reviewQuietReplies) && commit(block, pcm)
                }
                // Until a repaired notice is durable, the checked journal is the
                // only proof across restarts. Its committed ID prevents a duplicate.
                when {
                    !saved -> discard(id)
                    correctionsSaved() -> retire(id)
                    else -> {
                        pending.remove(file)
                        correcting += id
                    }
                }
            } catch (e: Exception) {
                // A full disk or unavailable key must not make the rest of the library inaccessible.
                logFailure(e)
            }
        }
        return pending.isEmpty()
    }

    private fun logFailure(e: Exception) = Log.w("TacitAudio", "Pending audio recovery failed: ${e.javaClass.simpleName}")

    private fun read(file: File, consume: (ByteBuffer) -> Unit): DailyBlock? {
        val id = file.nameWithoutExtension
        var block: DailyBlock? = null
        var offset = 0
        DataInputStream(file.inputStream().buffered()).use { input ->
            while (offset < BLOCK) {
                val plain = try {
                    val length = input.readInt()
                    if (length - AUDIO_SEAL_BYTES !in 2..(MAX_HEADER + 4 + (BLOCK - offset) * 2)) break
                    val record = ByteArray(length)
                    input.readFully(record)
                    open(binding(id, offset), record)
                } catch (_: EOFException) { break }
                catch (_: CorruptAudioFile) { break }
                try {
                    val part = ByteBuffer.wrap(plain).order(ByteOrder.LITTLE_ENDIAN)
                    if (offset == 0) {
                        val length = part.int
                        require(length in 1..MAX_HEADER && length <= part.remaining())
                        val header = JSONObject(String(plain, 4, length, Charsets.UTF_8))
                        block = DailyBlock(header.getLong("start"), header.getString("run"), header.getLong("frame"),
                            header.getString("session"), header.optString("scope").ifEmpty { null }, id,
                            header.optString(CAPTURE_DURING_ERASURE).ifEmpty { null }, header.optBoolean(REVIEW_QUIET),
                            header.opt("keepInterview") == true)
                        part.position(4 + length)
                    }
                    val length = part.remaining()
                    if (length == 0 || length % 2 != 0 || length / 2 > BLOCK - offset) break
                    consume(part)
                    offset += length / 2
                } finally { plain.fill(0) }
            }
        }
        return block
    }
}

/** The recorder never waits for storage, transcription, or a migration. Only copy new samples. */
internal class DailyAudioWrites(private val worker: Executor) {
    private val capacity = Semaphore(BLOCK * 2)
    val hasPendingWrites get() = capacity.availablePermits() < BLOCK * 2

    inner class Draft(val block: DailyBlock) {
        // Both the journal writer and the ordinary save hold the audio lock. Whichever writes
        // first fixes the batch for the entire block, including a block begun before any deletion.
        private var recordedHeader: DailyBlock? = null
        fun header(stamp: String?): DailyBlock =
            recordedHeader ?: block.copy(captureStamp = stamp).also { recordedHeader = it }

        private var queued = 0 // capture thread only
        @Volatile var closed = false // capture may discard while a write is waiting for the audio lock
        @Volatile private var failed = false

        fun protect(pcm: ShortArray, size: Int, write: (Int, ShortArray) -> Unit) {
            val offset = queued
            val count = size - offset
            // If I/O fell behind, the next check can retry the entire missing suffix.
            if (closed || failed || count <= 0 || !capacity.tryAcquire(count)) return
            val part = pcm.copyOfRange(offset, size)
            queued = size
            worker.execute {
                try {
                    if (!closed && !failed) write(offset, part)
                } catch (e: Exception) {
                    // Never append after a partial write. The normal full-block save remains independent.
                    failed = true
                    Log.w("TacitAudio", "Pending audio write failed: ${e.javaClass.simpleName}")
                } finally { part.fill(0); capacity.release(count) }
            }
        }
    }
}
