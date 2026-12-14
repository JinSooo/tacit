package top.jinso.tacit.audio

import android.system.Os
import android.system.OsConstants
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.Base64

internal fun silencePcm(bytes: ByteArray, ranges: List<IntRange>) {
    require(bytes.isNotEmpty() && bytes.size % 2 == 0)
    for (range in ranges) {
        require(!range.isEmpty() && range.first >= 0 && range.last < bytes.size / 2)
        bytes.fill(0, range.first * 2, (range.last + 1) * 2)
    }
}

/** Exact coordinates from the authenticated capture manifest, never inferred from wall time. */
internal data class SegmentDeleteBlock(
    val id: String, val first: Long, val count: Int, val ciphertext: String,
) {
    init {
        require(id.matches(Regex("[a-f0-9-]{36}")) && count in 1..31 * SAMPLE_RATE)
        require(first in 0..Long.MAX_VALUE - count)
    }
    val end get() = first + count
    val name get() = "$id.pcm.enc"

    fun ranges(cuts: List<LongRange>): List<IntRange> {
        val result = mutableListOf<IntRange>()
        for (cut in cuts.sortedBy { it.first }) {
            require(cut.first >= 0 && !cut.isEmpty())
            if (cut.last < first || cut.first >= end) continue
            val from = (maxOf(first, cut.first) - first).toInt()
            val last = (minOf(end - 1, cut.last) - first).toInt()
            val previous = result.lastOrNull()
            if (previous == null || previous.last + 1 < from) result.add(from..last)
            else result[result.lastIndex] = previous.first..maxOf(last, previous.last)
        }
        return result
    }
}

internal fun File.cutDigest(): String = Base64.getEncoder().encodeToString(
    MessageDigest.getInstance("SHA-256").digest(readBytes()),
)

/** Same-volume writes. The temporary name never becomes the GCM associated data. */
internal class SegmentDeleteFiles(
    val dir: File,
    private val seal: (String, ByteArray) -> ByteArray,
    private val reopen: (File) -> ByteArray,
    val probe: (String) -> Unit,
) {
    val ready = File(dir, "segment-ready")
    val stage get() = if (ready.exists()) ready else File(dir, "segment-pending")

    fun sync(directory: File) {
        check(directory.isDirectory)
        val fd = Os.open(directory.path, OsConstants.O_RDONLY, 0)
        try {
            probe("beforeDirSync")
            Os.fsync(fd)
            probe("afterDirSync")
        } finally { Os.close(fd) }
    }

    fun move(from: File, to: File) {
        probe("beforeRename")
        Os.rename(from.path, to.path)
        probe("afterRename")
        sync(to.parentFile!!)
        if (from.parentFile != to.parentFile) sync(from.parentFile!!)
    }

    fun write(target: File, plain: ByteArray) {
        val temporary = File(target.path + ".tmp")
        val encrypted = seal(target.name, plain)
        temporary.outputStream().use {
            it.write(encrypted)
            probe("beforeFileSync")
            it.fd.sync()
            probe("afterFileSync")
        }
        move(temporary, target)
    }

    fun <T> read(file: File, use: (ByteArray) -> T): T {
        val bytes = reopen(file)
        try { return use(bytes) } finally { bytes.fill(0) }
    }

    /** Reject an ambiguous AtomicFile recovery before signing a preparation proof. */
    fun original(name: String): File {
        require(name == File(name).name)
        val file = File(dir, name)
        check(file.isFile && !File(file.path + ".bak").exists() && !File(file.path + ".new").exists())
        return file
    }

    // Evidence for this prefix alone cannot authorize the rest of a recording. Never publish from here.
    // [clip] is the owner's committed metadata: its legacy file, or its row in the index database.
    fun stageKnownPrefix(owner: SegmentDeleteBlock, row: Int, next: SegmentDeleteBlock,
        clip: JSONObject = json(original(owner.id + META))) {
        check(clip.audioClipId() == owner.id && clip.getInt("samples") == owner.count)
        val utterance = clip.getJSONArray("utterances").getJSONObject(row)
        check(utterance.getInt("start").toLong() + utterance.getInt("length") == owner.count.toLong())
        val tail = checkNotNull(utterance.audioContinuation())
        check(tail.clipId == next.id && tail.samples in 1..next.count)
        stagePcm(next, listOf(next.first until next.first + tail.samples))
    }

    fun stagePcm(block: SegmentDeleteBlock, cuts: List<LongRange>): String {
        val ranges = block.ranges(cuts)
        require(ranges.isNotEmpty())
        val old = original(block.name)
        check(old.cutDigest() == block.ciphertext)
        val next = File(stage, block.name)
        read(old) { bytes ->
            check(bytes.size == block.count * 2)
            silencePcm(bytes, ranges)
            write(next, bytes)
            read(next) { check(it.contentEquals(bytes)) }
        }
        return next.cutDigest()
    }
}
