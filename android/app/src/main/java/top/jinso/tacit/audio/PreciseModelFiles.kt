package top.jinso.tacit.audio

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.data.reclaimFiles

/** A one-off download stays in its verified staging directory. It is never the installed model. */
internal class PreparedPreciseModel(val temporary: File? = null) : AutoCloseable {
    override fun close() {
        // On interruption the ordinary abandoned-download sweep can finish this job.
        temporary?.let { LocalTranscription.removeStage(it) }
    }
}

internal data class PreciseModelPreview(val files: List<Part>) {
    data class Part(val name: String, val bytes: Long, val modified: Long)
    val bytes = files.sumOf { it.bytes }
}

/** Only the catalog's own files can be released. Never walk the model directory recursively. */
internal class PreciseModelFiles(private val dir: File) {
    private fun knownFiles() = LocalTranscription.resources.flatMap { resource ->
        val file = File(dir, resource.path)
        if (resource.alternates.isEmpty()) listOf(file) else listOf(file, TiedWeights.partial(file))
    }

    fun discardIncomplete() {
        if (!dir.exists()) return
        check(Files.isDirectory(dir.toPath(), NOFOLLOW_LINKS) && !LocalTranscription.ready(dir))
        val entries = checkNotNull(dir.listFiles())
        val known = knownFiles()
        check(entries.all { it in known && Files.isRegularFile(it.toPath(), NOFOLLOW_LINKS) })
        check(!reclaimFiles(entries.toList()).incomplete && dir.delete())
    }

    fun preview(settings: TranscriptionSettings): PreciseModelPreview? {
        // Switching to cloud retains the preferred local quality for a later offline switch.
        if (settings.quality != "fast" || !Files.isDirectory(dir.toPath(), NOFOLLOW_LINKS)) return null
        val parts = knownFiles().mapNotNull { file ->
            if (!Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS)) return@mapNotNull null
            PreciseModelPreview.Part(file.name, file.length(), file.lastModified())
        }
        return PreciseModelPreview(parts).takeIf { it.bytes > 0 }
    }

    fun release(shown: PreciseModelPreview, settings: TranscriptionSettings): ReclaimedSpace {
        val current = preview(settings) ?: return ReclaimedSpace(0)
        if (current != shown) return ReclaimedSpace(0)
        val result = reclaimFiles(current.files.map { File(dir, it.name) })
        if (!result.incomplete) dir.delete() // only if empty
        return result
    }
}
