package top.jinso.tacit.data

import java.io.File
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes

internal enum class RecordingStopResult { SAVED, FENCED, FAILED, START_FAILED, START_UNCONFIRMED }

/** A failed SharedPreferences commit can still change its in-memory value. Keep a separate stop latch. */
internal class RecordingIntent(
    private val readWanted: () -> Boolean,
    private val writeWanted: (Boolean) -> Boolean,
    private val directory: () -> File,
    private val syncDirectory: (File) -> Unit,
) {
    @Volatile private var stopped = false
    @Volatile var stopResult = RecordingStopResult.SAVED
        private set

    val wanted: Boolean get() = !stopped && readWanted() && !stopFenceExists()

    fun stop(stopCapture: () -> Unit) {
        stopped = true
        try {
            stopCapture()
        } finally {
            stopResult = when {
                write(false) -> RecordingStopResult.SAVED
                saveStopFence() -> RecordingStopResult.FENCED
                else -> RecordingStopResult.FAILED
            }
        }
    }

    /** Called only after an explicit start has successfully opened the microphone. */
    fun start(): Boolean {
        if (write(true) && clearStopFence()) {
            stopResult = RecordingStopResult.SAVED
            stopped = false
            return true
        }
        // Roll back even when the failed commit only changed SharedPreferences in memory.
        stop {}
        // Preserve the reason the microphone was closed, including when rollback needed the fence.
        stopResult = if (stopResult == RecordingStopResult.FAILED) RecordingStopResult.START_UNCONFIRMED
            else RecordingStopResult.START_FAILED
        return false
    }

    private fun fence(root: File) = File(root, "microphone-stopped")

    private fun stopFenceExists(): Boolean = try {
        Files.readAttributes(fence(directory()).toPath(), BasicFileAttributes::class.java)
        true
    } catch (_: NoSuchFileException) {
        false
    } catch (_: Exception) {
        true
    }

    private fun saveStopFence(): Boolean = try {
        val root = directory()
        fence(root).outputStream().use { it.fd.sync() }
        syncDirectory(root)
        true
    } catch (_: Exception) {
        false
    }

    private fun clearStopFence(): Boolean = try {
        val root = directory()
        if (Files.deleteIfExists(fence(root).toPath())) syncDirectory(root)
        true
    } catch (_: Exception) {
        false
    }

    private fun write(value: Boolean): Boolean = try {
        writeWanted(value)
    } catch (_: Exception) {
        false
    }
}
