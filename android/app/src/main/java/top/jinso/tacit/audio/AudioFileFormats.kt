package top.jinso.tacit.audio

import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.IOException

/** A conversion never mutates the index, the retention clock, or a live capture journal.
 * All callers share AudioRuntime.lock. Only the short snapshot and commit sections take it.
 */
internal class AudioFileFormats(
    private val dir: File,
    private val gate: Any,
    private val idle: () -> Boolean,
    private val sync: () -> Unit,
    private val convert: (File, ByteArray, ByteArray, Boolean) -> ByteArray?,
    private val open: (File, ByteArray) -> ByteArray,
) {
    // One reserved sibling, never a committed recording or an AtomicFile backup.
    // The original is authoritative until rename. An interrupted write can only leave
    // this staging copy; discard it before any deletion or subsequent conversion.
    private val stage = File(dir, ".pcm-rewrite")
    init { synchronized(gate) { discardStage() } }
    private fun discardStage() {
        if (stage.exists()) {
            check(stage.delete())
            sync()
        }
    }

    private val rawMode = File(dir, "raw-pcm-mode")
    val legacy: Boolean get() = rawMode.exists()

    // Persist this *before* restoring anything. Even after a process death, subsequent
    // captures, imports and segment cuts must not create more compressed files.
    fun setLegacy(enabled: Boolean) {
        check(idle())
        if (enabled) {
            if (!legacy) rawMode.outputStream().use { it.fd.sync() }
            check(rawMode.isFile)
        } else if (legacy) check(rawMode.delete())
        sync()
    }

    /** Downgrade includes retained orphans. A torn atomic write is not proof of compatibility. */
    fun inventory(): Set<String> {
        check(idle())
        val ids = mutableSetOf<String>()
        for (name in dir.list() ?: throw IOException()) {
            check(!name.endsWith(".pcm.enc.bak") && !name.endsWith(".pcm.enc.new"))
            if (name.endsWith(".pcm.enc")) {
                val id = name.removeSuffix(".pcm.enc")
                check(clipIdPattern.matches(id))
                ids += id
            }
        }
        return ids
    }

    fun packed(id: String) = format(id) >= 3

    fun format(id: String): Int {
        require(clipIdPattern.matches(id))
        val file = File(dir, "$id.pcm.enc")
        check(file.isFile && !File(file.path + ".new").exists() && !File(file.path + ".bak").exists())
        return file.inputStream().use { it.read().also { v -> check(v in 1..PackedPcm.ARCHIVE) } }
    }

    class SpaceRequired : IOException()
    class Deferred : IOException()

    private fun requireSpace(bytes: Long) {
        if (dir.usableSpace < 32L * 1024 * 1024 + bytes) throw SpaceRequired()
    }

    private fun valid(file: File, restore: Boolean, allowed: () -> Boolean) {
        val id = file.name.removeSuffix(".pcm.enc")
        if (legacy != restore || !allowed() || !idle() || File(dir, "daily-pending/$id.enc").exists())
            throw Deferred()
        // Android may expose the app data directory through an alias. Check the leaf itself.
        check(file.isFile && OsConstants.S_ISREG(Os.lstat(file.path).st_mode))
        check(!File(file.path + ".bak").exists() && !File(file.path + ".new").exists())
        check(file.length() in (AUDIO_SEAL_BYTES + 2L)..(AUDIO_SEAL_BYTES + PackedPcm.MAX_PCM).toLong())
    }

    /** Positive means bytes saved, negative means expanded. No audio bytes are written in clear.
     * A changed input (including a user erasure during compression) must never be published over.
     */
    fun rewrite(lock: Any, id: String, samples: Int?, restore: Boolean, cutCapable: Boolean = false,
                allowed: () -> Boolean = { true }, probe: (String) -> Unit = {}): Long {
        require(clipIdPattern.matches(id))
        val file = File(dir, "$id.pcm.enc")
        val old = synchronized(lock) {
            valid(file, restore, allowed)
            val format = file.inputStream().use { it.read() }
            if (!restore && (format == PackedPcm.ARCHIVE || file.length() <= 4096 && format != 3)) return 0L
            // The public v2 format can be restored byte for byte. Never invalidate a
            // possible registration made by a different, pre-release format.
            if (cutCapable && format != 2 && format !in PackedPcm.versions) {
                check(!restore || format == 1)
                if (!restore) return 0L
            }
            file.readBytes()
        }
        val pcm = open(file, old)
        val replacement = try {
            check(pcm.size in 2..PackedPcm.MAX_PCM && pcm.size % 2 == 0)
            if (samples != null) check(samples in 1..31 * SAMPLE_RATE && samples * 2 == pcm.size)
            if (restore && old[0].toInt() in 1..2) return 0L
            val next = convert(file, old, pcm, restore) ?: return 0L
            check(if (restore) next[0].toInt() == 2 else next[0].toInt() in PackedPcm.versions && next.size < old.size)
            val verified = open(file, next)
            try { check(pcm.contentEquals(verified)) } finally { verified.fill(0) }
            next
        } finally { pcm.fill(0) }
        probe("verified")
        synchronized(lock) {
            synchronized(gate) {
                valid(file, restore, allowed)
                requireSpace(replacement.size.toLong())
                check(file.readBytes().contentEquals(old))
                publish(file, replacement, probe)
            }
        }
        return old.size.toLong() - replacement.size
    }

    private fun publish(file: File, encrypted: ByteArray, probe: (String) -> Unit) {
        val stamp = file.lastModified()
        check(stage.createNewFile())
        try {
            stage.outputStream().use {
                it.write(encrypted)
                check(stage.setLastModified(stamp))
                it.fd.sync()
            }
            probe("synced")
            check(stage.readBytes().contentEquals(encrypted))
            probe("checked")
            Os.rename(stage.path, file.path)
            sync()
            probe("committed")
        } finally { discardStage() }
    }
}
