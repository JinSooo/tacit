package top.jinso.tacit.data

import android.system.Os
import android.system.OsConstants
import java.io.File
import java.nio.file.FileVisitResult
import java.nio.file.FileVisitResult.CONTINUE
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes
import java.util.EnumMap
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal enum class LocalStorageKind { MODELS, HISTORY, AUDIO, IMPORTS, OTHER }

internal data class LocalStorageUsage(val breakdown: Map<LocalStorageKind, Long>) {
    val bytes = breakdown.values.fold(0L, Math::addExact)
}

private fun storageKind(relative: Path): LocalStorageKind {
    val first = relative.getName(0).toString()
    if (relative.nameCount == 1) return when (first) {
        "history.db", "history.db-wal", "history.db-shm", "history.db-journal" -> LocalStorageKind.HISTORY
        else -> LocalStorageKind.OTHER
    }
    return when (first) {
        "speech-models", "qnn-models", "qwen3-asr-0.6b", "transcription-download" -> LocalStorageKind.MODELS
        "audio" -> LocalStorageKind.AUDIO
        "media-imports" -> LocalStorageKind.IMPORTS
        else -> LocalStorageKind.OTHER
    }
}

// st_blocks counts 512-byte units, including for sparse files. Only multi-link files need a retained identity.
internal data class FileAllocation(val blocks: Long, val hardLink: Pair<Long, Long>? = null)

private fun allocation(path: Path): FileAllocation {
    val stat = Os.lstat(path.toString())
    check(OsConstants.S_ISREG(stat.st_mode))
    return FileAllocation(stat.st_blocks, if (stat.st_nlink > 1) stat.st_dev to stat.st_ino else null)
}

/** Scan only app data. A failed traversal must never become a partial total or a cleanup preview. */
internal suspend fun localStorageUsage(root: File, stat: (Path) -> FileAllocation = ::allocation): LocalStorageUsage {
    val context = currentCoroutineContext()
    context.ensureActive()
    val base = root.toPath()
    val totals = EnumMap<LocalStorageKind, Long>(LocalStorageKind::class.java)
    val links = mutableMapOf<Pair<Long, Long>, Pair<LocalStorageKind, Long>>()
    fun add(kind: LocalStorageKind, bytes: Long) {
        if (bytes > 0) totals[kind] = Math.addExact(totals[kind] ?: 0L, bytes)
    }

    // The default walk does not follow links. SimpleFileVisitor propagates both stat and directory errors.
    Files.walkFileTree(base, object : SimpleFileVisitor<Path>() {
        override fun preVisitDirectory(dir: Path, attrs: BasicFileAttributes): FileVisitResult {
            context.ensureActive()
            return CONTINUE
        }

        override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
            context.ensureActive()
            check(file != base) // A missing or replaced root is not an empty directory.
            if (!attrs.isRegularFile) return CONTINUE
            val (blocks, link) = stat(file)
            check(blocks >= 0)
            val bytes = Math.multiplyExact(blocks, 512L)
            val kind = storageKind(base.relativize(file))
            if (link == null) add(kind, bytes) else {
                // Prefer a known category over an alias in Other, independent of directory order.
                val previous = links[link]
                if (previous == null || kind < previous.first) links[link] = kind to bytes
            }
            return CONTINUE
        }
    })
    for ((kind, bytes) in links.values) {
        context.ensureActive()
        add(kind, bytes)
    }
    context.ensureActive()
    return LocalStorageUsage(totals)
}
