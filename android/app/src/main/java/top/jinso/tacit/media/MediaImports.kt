package top.jinso.tacit.media

import android.os.Process
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.fsyncDirectory
import top.jinso.tacit.data.Keys
import java.io.File
import java.io.InputStream
import java.util.concurrent.Executors

internal class MediaImports(private val app: TacitApp) {
    private val files = MediaLibrary(File(app.noBackupFilesDir, "media-imports"), Keys(app)::mediaKey, ::fsyncDirectory)
    val items = files.items
    private val error = MutableStateFlow(false)
    val failed = error.asStateFlow()
    private val pending = mutableMapOf<String, MediaItem>()
    private val worker = Executors.newSingleThreadExecutor { task ->
        Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
            task.run()
        }, "tacit-imported-media")
    }

    fun load() {
        try {
            val current = files.load()
            current.filter { it.state == MediaState.PROCESSING }.forEach(::enqueue)
            files.retryCleanup()
            error.value = false
        } catch (_: Exception) { error.value = true }
    }

    fun save(batch: MediaBatch, index: Int, selection: MediaSelection, input: InputStream, active: () -> Unit): SaveMedia {
        val result = files.save(batch, index, selection, input, active)
        if (result is SaveMedia.Saved && result.item.state == MediaState.PROCESSING) enqueue(result.item)
        return result
    }

    fun open(id: String) = files.open(id)
    fun delete(id: String) = files.delete(id)
    fun retry(id: String) { files.retry(id)?.let(::enqueue) }

    @Synchronized private fun enqueue(item: MediaItem) {
        // A quick retry can start while the preceding attempt is still leaving its finally block.
        if (pending[item.id] === item || items.value.orEmpty().none { it === item }) return
        pending[item.id] = item
        worker.execute {
            fun active() = check(items.value.orEmpty().any { it === item })
            try {
                val result = try {
                    active()
                    analyzeMedia(app, item, { files.open(item.id) }, ::active)
                } catch (_: OutOfMemoryError) {
                    MediaAnalysis(failure = MediaFailure.MEMORY)
                } catch (_: Exception) {
                    MediaAnalysis(failure = MediaFailure.DECODE)
                }
                files.finish(item, result)
            } catch (_: Exception) {
                // The durable entry is still pending. A new load can safely retry publication.
                error.value = true
            } finally {
                synchronized(this) { if (pending[item.id] === item) pending.remove(item.id) }
            }
        }
    }
}
