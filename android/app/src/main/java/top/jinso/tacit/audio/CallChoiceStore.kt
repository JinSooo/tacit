package top.jinso.tacit.audio

import java.io.File
import java.nio.file.Files
import java.security.MessageDigest

/**
 * Restoring a call session requires the exact installation set in preferences AND a
 * matching receipt in private, non-backed-up storage. Only an acknowledged session
 * can create the receipt. An old preference or an interruption alert cannot.
 */
internal class CallChoiceStore(
    private val directory: () -> File,
    private val commit: (Set<String>?) -> Boolean,
    private val sync: (File) -> Unit = ::fsyncDirectory,
) {
    private fun receipt(root: File) = File(root, "call-recording.choice")

    // Installation identities are already fixed-size, URL-safe hashes.
    private fun digest(scope: Set<String>) = MessageDigest.getInstance("SHA-256")
        .digest(scope.sorted().joinToString("\n").encodeToByteArray())

    fun confirmed(scope: Set<String>): Boolean {
        if (scope.isEmpty()) return false
        return try {
            val file = receipt(directory())
            val expected = digest(scope)
            file.length() == expected.size.toLong() && file.readBytes().contentEquals(expected)
        } catch (_: Exception) { false }
    }

    fun enable(scope: Set<String>): Boolean {
        if (!persist(scope)) return false
        // An empty set can only arm the legacy interruption reminder.
        if (scope.isEmpty()) return true
        return try {
            val root = directory()
            // A partial receipt must fail closed. Never restore a backup of an old grant.
            receipt(root).outputStream().use {
                it.write(digest(scope))
                it.fd.sync()
            }
            sync(root)
            true
        } catch (_: Exception) {
            removeReceipt()
            false
        }
    }

    fun revoke(): Boolean {
        // Unlink first: even a completely full device may still allow deletion.
        // Always try both. Either durable change invalidates the old choice.
        val removed = removeReceipt()
        val cleared = persist(null)
        return removed || cleared
    }

    private fun removeReceipt() = try {
        val root = directory()
        Files.deleteIfExists(receipt(root).toPath())
        sync(root)
        true
    } catch (_: Exception) { false }

    private fun persist(scope: Set<String>?) = try { commit(scope) } catch (_: Exception) { false }
}
