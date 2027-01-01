package top.jinso.tacit.audio

import android.app.ActivityManager
import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import top.jinso.tacit.R
import top.jinso.tacit.core.Secrets
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS

internal object LocalTranscription {
    private val term = Regex("""[\p{L}\p{N}][\p{L}\p{N} ._+-]{1,31}""")
    private val newline = Regex("""\R+""")
    fun names(terms: List<String>) = terms.asSequence().map(String::trim)
        .filter { term.matches(it) && Secrets.redact(it).count == 0 }.distinctBy { it.lowercase() }.take(24).toList()

    fun prompt(terms: List<String>): String {
        val names = names(terms)
        return if (names.isEmpty()) "" else names.joinToString(", ", "Preserve spelling: ")
    }

    fun line(value: String): String? = newline.replace(value, " ").trim()
        .takeIf { '\u0000' !in it && it.any(Char::isLetterOrDigit) }

    private val entry = JSONObject(LOCAL_TRANSCRIPTION_JSON)
    val resources = entry.getJSONArray("files").objects().map { file ->
        val name = file.getString("file")
        val sources = entry.getJSONArray("sources")
        val urls = List(sources.length()) { sources.getString(it) + "/" + name }
        val compact = file.optJSONObject("compact")?.let { it.getLong("bytes") to it.getString("sha256") }
        SpeechModelResource(name, urls.first(), file.getLong("bytes"), file.getString("sha256"), urls.drop(1),
            alternates = listOfNotNull(compact))
    }
    val bytes = resources.sumOf { it.bytes }
    fun directory(context: Context) = File(context.noBackupFilesDir, entry.getString("directory"))
    private fun downloads(context: Context) = File(context.noBackupFilesDir, "transcription-download")
    fun ready(context: Context) = ready(directory(context))
    fun ready(dir: File) = Files.isDirectory(dir.toPath(), NOFOLLOW_LINKS) && resources.all {
        val file = File(dir, it.path)
        Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS) && it.acceptsSize(file.length())
    }

    /** Both ends of the private decoder connection must agree on the exact model being opened. */
    fun requireModel(context: Context, model: File): File {
        require(model == directory(context) || isStage(downloads(context), model))
        check(ready(model))
        return model
    }

    fun packed(context: Context): Boolean {
        val dir = directory(context)
        return Files.isDirectory(dir.toPath(), NOFOLLOW_LINKS) && resources.any { resource ->
            val file = File(dir, resource.path)
            resource.alternates.isNotEmpty() && Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS) &&
                resource.alternates.any { it.first == file.length() }
        }
    }

    // A stopped conversion may have left a nearly complete second copy, even on battery.
    private fun clearPartial(dir: File) {
        if (!Files.isDirectory(dir.toPath(), NOFOLLOW_LINKS)) return
        for (resource in resources) if (resource.alternates.isNotEmpty()) {
            val part = TiedWeights.partial(File(dir, resource.path))
            if (Files.isRegularFile(part.toPath(), NOFOLLOW_LINKS)) check(part.delete())
        }
    }

    // Maintenance runs outside download progress. Even a failed conversion can remove a partial.
    private val maintenanceRevision = MutableStateFlow(0L)
    val maintenanceChanges = maintenanceRevision.asStateFlow()
    private inline fun maintain(work: () -> Unit) {
        try { work() } finally { maintenanceRevision.update { it + 1 } }
    }

    @Synchronized fun restoreInstalled(context: Context) = maintain {
        val dir = directory(context)
        clearPartial(dir)
        if (!packed(context)) return@maintain
        PreciseSession.whileIdle {
            check(ready(dir))
            for (resource in resources) {
                val file = File(dir, resource.path)
                if (file.length() != resource.bytes) check(TiedWeights.restore(file, resource))
            }
            check(ready(dir) && !packed(context))
        }
    }

    private fun compact(dir: File, cancellation: ModelDownloadCancellation) {
        for (resource in resources) {
            if (resource.alternates.isNotEmpty()) TiedWeights.compact(File(dir, resource.path), resource, cancellation)
        }
    }

    private val downloadStage = Regex("[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
    private const val ONE_OFF = ".single-recording"
    private fun isStage(work: File, dir: File) = dir.parentFile == work && downloadStage.matches(dir.name) &&
        Files.isDirectory(work.toPath(), NOFOLLOW_LINKS) && Files.isDirectory(dir.toPath(), NOFOLLOW_LINKS)

    fun removeStage(dir: File) {
        val work = dir.parentFile ?: return
        if (work.name != "transcription-download" || !isStage(work, dir)) return
        // All three files are direct children. Never follow a nested directory or symlink.
        resources.forEach { File(dir, it.path).delete() }
        if (resources.none { File(dir, it.path).exists() }) File(dir, ONE_OFF).delete()
        dir.delete()
    }

    // Runs on the single model worker, after the previous decoder has closed. A marked
    // temporary model left by a process death need not wait for the partial-download timeout.
    fun clearAbandonedDownloads(work: File) {
        work.listFiles()?.filter { isStage(work, it) }?.forEach { stage ->
            if (File(stage, ONE_OFF).isFile) removeStage(stage)
            else {
                val files = stage.listFiles() ?: return@forEach
                if (files.all { Files.isRegularFile(it.toPath(), NOFOLLOW_LINKS) } && SpeechModels.abandonedStage(stage)) {
                    files.forEach { it.delete() }
                    stage.delete()
                }
            }
        }
    }

    @Synchronized fun compactInstalled(context: Context, legacy: () -> Boolean) = maintain {
        clearAbandonedDownloads(downloads(context))
        clearPartial(directory(context))
        if (!legacy() && ready(context) && context.getSystemService(android.os.BatteryManager::class.java)?.isCharging == true) {
            compact(directory(context), ModelDownloadCancellation())
        }
    }

    // The native decoder has its own, short-lived process. Leave room for ongoing capture.
    fun hasMemory(context: Context): Boolean {
        val info = ActivityManager.MemoryInfo()
        context.getSystemService(ActivityManager::class.java).getMemoryInfo(info)
        return !info.lowMemory && info.availMem >= 3200L * 1024 * 1024
    }

    @Synchronized fun prepare(context: Context, cancellation: ModelDownloadCancellation,
                              progress: (Long) -> Unit, oneOff: Boolean, allowDownload: Boolean,
                              legacy: () -> Boolean): PreparedPreciseModel {
        clearPartial(directory(context))
        if (ready(context)) {
            if (!oneOff && !legacy()) compact(directory(context), cancellation)
            return PreparedPreciseModel()
        }
        // A stale confirmation of a cached model must never become an unannounced download.
        if (!allowDownload) throw SpeechModelProblem(R.string.asr_failed)
        val work = downloads(context).apply { mkdirs() }
        check(Files.isDirectory(work.toPath(), NOFOLLOW_LINKS))
        clearAbandonedDownloads(work)
        val staged = SpeechModelDownload(resources).prepare(work, cancellation, onStage = { dir ->
            // Leave evidence of ownership before receiving the first byte, including on process death.
            if (oneOff) check(File(dir, ONE_OFF).createNewFile())
        }) { received, _ -> progress(received) }
        if (oneOff) return PreparedPreciseModel(staged)
        try {
            if (!legacy()) compact(staged, cancellation)
            cancellation.commit {
                val target = directory(context)
                if (!ready(context)) {
                    PreciseModelFiles(target).discardIncomplete()
                    check(staged.renameTo(target))
                }
            }
            return PreparedPreciseModel()
        } finally { if (staged.exists()) staged.deleteRecursively() }
    }
}

/** JNI is loaded only in the private :qwen process. */
internal object Qwen {
    init { System.loadLibrary("tacit_qwen") }
    external fun open(directory: String, prompt: String): Long
    external fun decode(handle: Long, pcm: FloatArray, prompt: String): ByteArray?
    external fun close(handle: Long)
}

// Service destruction posts cleanup asynchronously. A rapid rebind can create a
// second service before the old cleanup runs. Both share one native thread pool.
internal object PreciseDecoder {
    private var owner: Any? = null
    private var handle = 0L

    @Synchronized fun load(session: Any, path: String) {
        if (handle != 0L) Qwen.close(handle)
        handle = 0L
        owner = null
        handle = Qwen.open(path, "")
        check(handle != 0L)
        owner = session
    }

    @Synchronized fun decode(session: Any, pcm: FloatArray, prompt: String): String {
        check(owner === session)
        return checkNotNull(Qwen.decode(handle, pcm, prompt)).decodeToString(throwOnInvalidSequence = true)
    }

    @Synchronized fun release(session: Any) {
        if (session !== owner) return
        Qwen.close(handle)
        handle = 0L
        owner = null
    }
}

internal class EmptyRecognition : Exception()

internal interface PreciseTranscription : AutoCloseable {
    fun transcribe(pcm: FloatArray, terms: List<String>): String
}

/** Serialize manual and automatic transcription so that only one model occupies memory. */
internal class PreciseSession private constructor(private val client: QnnClient) : PreciseTranscription {
    override fun transcribe(pcm: FloatArray, terms: List<String>): String {
        val prompt = LocalTranscription.prompt(terms)
        return QnnPolicy.transcribe(pcm) {
            LocalTranscription.line(client.transcribe(it, prompt)) ?: throw EmptyRecognition()
        }
    }

    override fun close() {
        try { client.close() } finally { permit.release() }
    }

    companion object {
        private val permit = java.util.concurrent.Semaphore(1)
        fun <T> whileIdle(block: () -> T): T {
            check(permit.tryAcquire())
            try { return block() } finally { permit.release() }
        }

        fun open(context: Context, temporary: File? = null): PreciseSession {
            check(permit.tryAcquire())
            return try {
                val dir = LocalTranscription.requireModel(context, temporary ?: LocalTranscription.directory(context))
                check(LocalTranscription.hasMemory(context))
                val client = QnnClient(context, dir, precise = true)
                try {
                    client.validate()
                    PreciseSession(client)
                } catch (error: Throwable) {
                    client.close()
                    throw error
                }
            } catch (error: Throwable) {
                permit.release()
                throw error
            }
        }
    }
}

internal class LocalQualityEngine(
    private val fallback: SpeechEngine, private val selected: () -> Boolean, private val open: () -> PreciseTranscription,
    private val failedToLoad: () -> Unit = {
        android.util.Log.w("TacitAudio", "Precise transcription unavailable, using fast transcription")
    },
    vocabulary: () -> TranscriptionVocabulary = { TranscriptionVocabulary(emptyList(), null) },
) : SpeechEngine by fallback, AutoCloseable {
    private val names by lazy(vocabulary)
    private var session: PreciseTranscription? = null
    private var failed = false

    override fun transcribe(samples: FloatArray) = recognize(samples).text

    override fun recognizeSelectedOnDevice(samples: FloatArray) = recognize(samples)

    override fun recognize(samples: FloatArray): SpeechRecognition {
        var draft: SpeechRecognition? = null
        if (!failed && selected()) {
            try {
                val active = session ?: open().also { session = it }
                if (!names.isEmpty) {
                    draft = try { fallback.recognize(samples) }
                    catch (e: AudioProcessingUnavailable) { throw e }
                    catch (_: Exception) { null }
                }
                return SpeechRecognition(active.transcribe(samples, names.supported(draft?.text.orEmpty())))
            } catch (e: AudioProcessingUnavailable) {
                throw e
            } catch (_: EmptyRecognition) {
                // Noise in this sentence must not downgrade the rest of the recording.
                return draft ?: fallback.recognize(samples)
            } catch (_: Exception) {
                failed = true
                close()
                failedToLoad()
            }
        }
        return draft ?: fallback.recognize(samples)
    }

    override fun close() { session?.close(); session = null }
}
