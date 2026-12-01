package top.jinso.tacit.data

import java.io.File

internal data class ReclaimedSpace(val bytes: Long, val incomplete: Boolean = false)

/** Include AtomicFile's recovery files. Remove them before the base so a retry cannot restore discarded data. */
internal fun atomicCopyPaths(base: File) = listOf(File(base.path + ".bak"), File(base.path + ".new"), base)

internal fun File.storedBytes(): Long = if (isFile) length() else 0L

internal fun reclaimFiles(files: List<File>): ReclaimedSpace {
    var bytes = 0L
    for (file in files) {
        if (!file.exists()) continue
        val size = file.storedBytes()
        if (!file.isFile) return ReclaimedSpace(bytes, incomplete = true)
        if (file.delete()) bytes += size
        else if (file.exists()) return ReclaimedSpace(bytes, incomplete = true)
    }
    return ReclaimedSpace(bytes)
}
