package top.jinso.tacit.audio

import android.util.Log
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Semaphore
import org.json.JSONObject

private const val BLOCK = SAMPLE_RATE * AUDIO_CLIP_SECONDS
private const val MAX_HEADER = 1024

/** A random future clip ID. No recording times or session IDs in directory entries. */
internal data class DailyBlock(
    val start: Long, val run: String, val firstFrame: Long, val session: String, val scope: String?,
    val id: String = UUID.randomUUID().toString(),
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
) {
    private var oldest = Long.MIN_VALUE
    private var interrupted: MutableSet<File>? = null
    private var listingFailed = false
    private fun file(id: String): File {
        require(id.matches(clipIdPattern))
        return File(dir, "$id.enc")
    }
    private fun binding(id: String, offset: Int) = "daily-v1/$id/$offset"

    fun append(block: DailyBlock, offset: Int, pcm: ShortArray) {
        // If startup couldn't take a snapshot, don't mix new files into a future retry.
        check(!listingFailed)
        require(offset >= 0 && pcm.size in 1..(BLOCK - offset))
        val header = if (offset == 0) JSONObject().put("start", block.start).put("run", block.run)
            .put("frame", block.firstFrame).put("session", block.session).put("scope", block.scope)
            .toString().encodeToByteArray() else null
        val bytes = ByteBuffer.allocate(pcm.size * 2 + if (header == null) 0 else 4 + header.size)
            .order(ByteOrder.LITTLE_ENDIAN)
        val encrypted = try {
            if (header != null) bytes.putInt(header.size).put(header)
            bytes.asShortBuffer().put(pcm)
            seal(binding(block.id, offset), bytes.array())
        } finally { bytes.array().fill(0) }
        val target = file(block.id)
        if (offset == 0) {
            check(dir.isDirectory || dir.mkdir())
            check(target.createNewFile())
            oldest = minOf(oldest, block.start)
        } else check(target.isFile)
        val frame = ByteBuffer.allocate(4 + encrypted.size).putInt(encrypted.size).put(encrypted)
        FileOutputStream(target, true).use { it.write(frame.array()) }
    }

    private fun files(): Array<File> = if (!dir.isDirectory) emptyArray() else
        checkNotNull(dir.listFiles { f -> f.name.endsWith(".enc") }) { "Pending audio unreadable" }

    fun remove(id: String) {
        val target = file(id)
        check(!target.exists() || target.delete()) { "Pending audio cleanup failed" }
        interrupted?.remove(target)
    }

    fun clear() = files().forEach { remove(it.nameWithoutExtension) }

    /** Preview and deletion use the same clock, including a torn first record's file-time fallback. */
    fun forEachBlock(visit: (id: String, start: Long, samples: Int) -> Unit) {
        for (file in files()) {
            var size = 0
            val block = read(file) { size += it.remaining() / 2 }
            visit(file.nameWithoutExtension, block?.start ?: file.lastModified(), size)
        }
    }

    fun removeBefore(until: Long, matches: (id: String, start: Long, samples: Int) -> Boolean) {
        if (oldest >= until) return
        var earliest = Long.MAX_VALUE
        forEachBlock { id, start, size ->
            if (start < until && matches(id, start, size)) remove(id)
            else earliest = minOf(earliest, start)
        }
        oldest = earliest
    }

    /** Snapshot once. A later retry must never publish the recorder's current, still growing block. */
    fun recover(commit: (DailyBlock, ShortArray) -> Unit): Boolean {
        val pending = interrupted ?: try {
            files().toMutableSet().also { interrupted = it; listingFailed = false }
        } catch (e: Exception) {
            listingFailed = true
            logFailure(e)
            return false
        }
        if (pending.isEmpty()) return true
        val buffer = ShortArray(BLOCK)
        for (file in pending.toList()) {
            var size = 0
            try {
                val block = read(file) { part ->
                    val samples = part.asShortBuffer()
                    val count = samples.remaining()
                    samples.get(buffer, size, count)
                    size += count
                }
                if (block != null && (size >= MIN_VOICE_SAMPLES || block.firstFrame > 0)) {
                    val pcm = buffer.copyOf(size)
                    try { commit(block, pcm) } finally { pcm.fill(0) }
                }
                // Commit before unlink. If killed between these steps, the final ID deduplicates the retry.
                remove(file.nameWithoutExtension)
            } catch (e: Exception) {
                // A full disk or unavailable key must not make the rest of the library inaccessible.
                logFailure(e)
            } finally { buffer.fill(0, 0, size) }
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
                            header.getString("session"), header.optString("scope").ifEmpty { null }, id)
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
