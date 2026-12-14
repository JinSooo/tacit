package top.jinso.tacit.audio

import android.app.ActivityManager
import android.content.Context
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import java.io.File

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
    private val resources = entry.getJSONArray("files").objects().map { file ->
        val name = file.getString("file")
        val sources = entry.getJSONArray("sources")
        val urls = List(sources.length()) { sources.getString(it) + "/" + name }
        SpeechModelResource(name, urls.first(), file.getLong("bytes"), file.getString("sha256"), urls.drop(1))
    }
    val bytes = resources.sumOf { it.bytes }
    fun directory(context: Context) = File(context.noBackupFilesDir, entry.getString("directory"))
    fun ready(context: Context) = resources.all { File(directory(context), it.path).length() == it.bytes }

    // The native decoder has its own, short-lived process. Leave room for ongoing capture.
    fun hasMemory(context: Context): Boolean {
        val info = ActivityManager.MemoryInfo()
        context.getSystemService(ActivityManager::class.java).getMemoryInfo(info)
        return !info.lowMemory && info.availMem >= 3200L * 1024 * 1024
    }

    @Synchronized fun prepare(context: Context, cancellation: ModelDownloadCancellation,
                              progress: (Long) -> Unit) {
        if (ready(context)) return
        val work = File(context.noBackupFilesDir, "transcription-download").apply { mkdirs() }
        work.listFiles()?.filter { it.isDirectory && SpeechModels.abandonedStage(it) }?.forEach { it.deleteRecursively() }
        val staged = SpeechModelDownload(resources).prepare(work, cancellation) { received, _ -> progress(received) }
        try {
            cancellation.commit {
                val target = directory(context)
                if (!ready(context)) {
                    if (target.exists()) check(target.deleteRecursively())
                    check(staged.renameTo(target))
                }
            }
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
        fun open(context: Context): PreciseSession {
            check(LocalTranscription.ready(context) && LocalTranscription.hasMemory(context))
            check(permit.tryAcquire())
            val client = QnnClient(context, LocalTranscription.directory(context), precise = true)
            return try {
                client.validate()
                PreciseSession(client)
            } catch (error: Throwable) {
                client.close()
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
