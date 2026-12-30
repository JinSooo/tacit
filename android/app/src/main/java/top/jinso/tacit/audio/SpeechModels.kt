package top.jinso.tacit.audio

import top.jinso.tacit.R
import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.util.AtomicFile
import com.k2fsa.sherpa.onnx.*
import java.io.File
import java.util.UUID

internal class SpeechModels(private val context: Context) {
    private val root = File(context.noBackupFilesDir, "speech-models").apply { mkdirs() }
    private val pointer = AtomicFile(File(root, "current"))
    init {
        // A killed download/import has no pointer. Remove only our orphan UUID directories, and only once they sit
        // idle: another instance (the maintenance worker) may be downloading or validating into one right now.
        val active = current()
        root.listFiles()?.filter { it.isDirectory && it != active && Regex("[a-f0-9-]{36}").matches(it.name) &&
            abandonedStage(it) }?.forEach { it.deleteRecursively() }
    }
    @Synchronized fun current(): File? = runCatching {
        val name = String(pointer.readFully(), Charsets.UTF_8)
        require(Regex("[a-f0-9-]{36}").matches(name))
        File(root, name).takeIf(PackedSpeechModels::ready)
    }.getOrNull()
    /** Stage all four resources, load real native sessions, then atomically switch one pointer. */
    fun import(tree: Uri): File {
        if (!DocumentsContract.isTreeUri(tree)) throw SpeechModelProblem(R.string.model_folder_required)
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val files = required.associateWith { path ->
            path.split('/').fold<String, String?>(rootId) { parent, part ->
                parent?.let { childDocument(tree, it, part) }
            }
        }
        val missing = files.filterValues { it == null }.keys
        if (missing.isNotEmpty()) throw SpeechModelProblem(R.string.model_folder_incomplete, missing.joinToString(", "))
        val stage = File(root, UUID.randomUUID().toString()).apply { mkdirs() }
        try {
            for ((path, id) in files) {
                val uri = DocumentsContract.buildDocumentUriUsingTree(tree, requireNotNull(id))
                val out = File(stage, path).apply { parentFile!!.mkdirs() }
                context.contentResolver.openInputStream(uri)!!.use { input ->
                    out.outputStream().use { output ->
                        val buffer = ByteArray(65536); var total = 0L
                        while (true) {
                            val n = input.read(buffer); if (n < 0) break
                            total += n; require(total <= 1_000_000_000L) { "模型文件过大" }
                            output.write(buffer, 0, n)
                        }
                        require(total > if (path.endsWith(".onnx")) 1024 else 10) { "模型文件为空或不完整" }
                        output.fd.sync()
                    }
                }
            }
            return activate(stage)
        } catch (e: Throwable) { stage.deleteRecursively(); throw e }
    }
    private fun childDocument(tree: Uri, parent: String, name: String): String? {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent)
        var found: String? = null
        context.contentResolver.query(children, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) if (cursor.getString(1) == name) {
                if (found != null) throw SpeechModelProblem(R.string.model_folder_duplicate, name)
                found = cursor.getString(0)
            }
        }
        return found
    }

    /** USB/debug installer stages only explicitly approved model resources here. */
    fun installStaged(): File {
        val incoming = File(root, "incoming")
        require(required.all { File(incoming, it).isFile && File(incoming, it).length() > 10 }) { "模型文件尚未复制完整" }
        val stage = File(root, UUID.randomUUID().toString())
        check(incoming.renameTo(stage)) { "模型安装失败" }
        return activate(stage)
    }
    fun download(cancellation: ModelDownloadCancellation, progress: (Long, String) -> Unit): File =
        SpeechModelDownload().prepare(root, cancellation, progress)

    /** True when the installed models lack the music detector, so a background fetch is worthwhile. */
    fun taggingMissing(): Boolean = current()?.let { dir -> tagging.any { !File(dir, it).isFile } } == true
    fun supplementTagging() { current()?.let { installTagging(it) } }

    fun activate(stage: File, cancellation: ModelDownloadCancellation = ModelDownloadCancellation()): File =
        activatePreparedSpeechModels(stage, cancellation, { LocalSpeechEngine(context, it).use { engine -> engine.validate() } }) {
            synchronized(this) {
                val previous = current()
                val stream = pointer.startWrite()
                try {
                    stream.write(it.name.toByteArray())
                    pointer.finishWrite(stream)
                    if (current() != it) throw SpeechModelProblem(R.string.model_activation_failed)
                }
                catch (e: Throwable) { pointer.failWrite(stream); throw e }
                // Never delete another in-flight staging directory. Cleanup cannot invalidate a commit.
                if (previous != null && previous != it) runCatching { previous.deleteRecursively() }
            }
        }
    companion object {
        /** No file in the stage changed for an hour: a live download or validation always touches one sooner. */
        internal fun abandonedStage(dir: File, now: Long = System.currentTimeMillis()): Boolean =
            dir.walkTopDown().maxOf { it.lastModified() } < now - 60 * 60 * 1000L
        val required = listOf("sense-voice/model.int8.onnx", "sense-voice/tokens.txt", "silero_vad.onnx",
            "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx")
        val tagging = SpeechModelCatalog.tagging.map { it.path }
    }
}

internal data class VoiceSegment(val start: Int, val samples: FloatArray, val vector: FloatArray)
private const val VOICEPRINT_CHUNK = 3 * SAMPLE_RATE
private const val TAGGING_WINDOW = 3 * SAMPLE_RATE
private const val TAIL_SAMPLES = 3 * SAMPLE_RATE
internal class LocalSpeechEngine(private val context: Context, private val dir: File, private val language: String = "auto") : AutoCloseable, SpeechEngine {
    private var vad: Vad? = null
    private var tailVad: Vad? = null
    private var replyVad: Vad? = null
    private var speaker: SpeakerEmbeddingExtractor? = null
    private var recognizer: OfflineRecognizer? = null
    private var tagger: AudioTagging? = null
    private val taggingFiles = SpeechModels.tagging.map { File(dir, it) }
    private fun tagger() = tagger ?: if (!taggingFiles.all { it.isFile }) null else AudioTagging(config = AudioTaggingConfig(
        model = AudioTaggingModelConfig(ced = taggingFiles[0].path, numThreads = 1, debug = false, provider = "cpu"),
        labels = taggingFiles[1].path, topK = 10)).also { tagger = it }
    /** AudioSet probabilities for one span, or null when the optional music detector is not installed. */
    internal fun tags(samples: FloatArray): Map<Int, Float>? {
        if (!AudioPolicy.canTag(samples.size)) return null
        val detector = runCatching { tagger() }.getOrNull() ?: return null
        return classify(detector, samples)
    }

    private fun classify(detector: AudioTagging, samples: FloatArray): Map<Int, Float> {
        // Like the voiceprint arena, ONNX memory follows input length; 3 s from the middle is enough to hear a song.
        val from = maxOf(0, (samples.size - TAGGING_WINDOW) / 2)
        val window = samples.copyOfRange(from, minOf(samples.size, from + TAGGING_WINDOW))
        return try {
            val stream = detector.createStream()
            try {
                stream.acceptWaveform(window, SAMPLE_RATE)
                detector.compute(stream, 10).associate { it.index to it.prob }
            } finally { stream.release() }
        } finally { window.fill(0f) }
    }
    /** Songs from another device's speaker pass VAD; they must not become voices or transcripts. */
    internal fun music(samples: FloatArray): Boolean = tags(samples)?.let(AudioPolicy::music) == true
    private inline fun <T> loadSession(create: () -> T): T = try { create() }
    catch (error: Exception) { throw AudioProcessingUnavailable(error) }
    catch (error: LinkageError) { throw AudioProcessingUnavailable(error) }

    private fun vad() = vad ?: loadSession { Vad(config = VadModelConfig(sileroVadModelConfig = SileroVadModelConfig(
        model = File(dir, "silero_vad.onnx").path, minSilenceDuration = .5f,
        minSpeechDuration = .5f, maxSpeechDuration = 5f))) }.also { vad = it }
    /**
     * Reports speech from its second 32 ms frame until .6 s after its last one. [vad] needs half a second to
     * call it speech, so it cannot tell a quiet end from a sentence that has just begun.
     */
    private fun tailVad() = tailVad ?: loadSession { Vad(config = VadModelConfig(sileroVadModelConfig = SileroVadModelConfig(
        model = File(dir, "silero_vad.onnx").path, threshold = .35f, minSilenceDuration = .6f,
        minSpeechDuration = .03f, maxSpeechDuration = 30f))) }.also { tailVad = it }
    private fun speaker() = speaker ?: loadSession {
        PackedSpeechModels.load(context, dir, SpeechModels.required[3]) { assets, path ->
            SpeakerEmbeddingExtractor(assets, SpeakerEmbeddingExtractorConfig(model = path, numThreads = 2,
                debug = false, provider = "cpu"))
        }
    }.also { speaker = it }

    private fun recognizer() = recognizer ?: loadSession {
        PackedSpeechModels.load(context, dir, SpeechModels.required[0]) { assets, path ->
            val tokens = if (assets != null) PackedSpeechModels.tokens() else File(dir, SpeechModels.required[1]).path
            OfflineRecognizer(assets, OfflineRecognizerConfig(modelConfig = OfflineModelConfig(
                senseVoice = OfflineSenseVoiceModelConfig(model = path, language = language),
                tokens = tokens, numThreads = 2, debug = false, provider = "cpu")))
        }
    }.also { recognizer = it }

    // Loading sessions validates model graph/schema; this never decodes user audio.
    fun validate() {
        try { vad(); speaker() } finally { finishAnalysis() }
        try { recognizer() } finally { finishTranscription() }
    }
    /**
     * The ONNX arena keeps its peak forever and grows with input length (30 s ≈ 600 MB, 3 s ≈ 100 MB), and
     * real VAD spans run past maxSpeechDuration (p95 13 s). Long spans are embedded in ≤3 s chunks and averaged.
     */
    internal fun voiceprint(samples: FloatArray): FloatArray? {
        if (samples.isEmpty()) return null
        val extractor = speaker()
        val chunks = (samples.size + VOICEPRINT_CHUNK - 1) / VOICEPRINT_CHUNK
        val size = (samples.size + chunks - 1) / chunks
        var sum: FloatArray? = null
        for (from in 0 until samples.size step size) {
            val stream = extractor.createStream()
            val chunk = samples.copyOfRange(from, minOf(samples.size, from + size))
            try {
                stream.acceptWaveform(chunk, SAMPLE_RATE); stream.inputFinished()
                if (!extractor.isReady(stream)) continue
                val v = AudioPolicy.unit(extractor.compute(stream))
                sum = sum?.also { acc -> v.indices.forEach { acc[it] += v[it] } } ?: v
            } finally { stream.release(); chunk.fill(0f) }
        }
        return sum?.let { AudioPolicy.unit(it) }
    }
    override fun detector(): SpeechDetector {
        return object : SpeechDetector {
            // A tail probe can defer the whole clip. Only open the main session when streaming starts.
            override val speaking get() = vad().isSpeechDetected()
            override fun accept(frame: FloatArray) = vad().acceptWaveform(frame)
            override fun next(): DetectedSpeech? {
                val native = vad()
                if (native.empty()) return null
                val segment = native.front()
                native.pop()
                return DetectedSpeech(segment.start, segment.samples)
            }
            override fun reset() = vad().reset()
            override fun flush() = vad().flush()
            override fun endsQuietly(pcm: FloatArray): Boolean {
                // The tail detector needs two frames. A sudden onset in the last 32 ms
                // can still be the start of a word, so keep waiting for the next clip.
                if (pcm.size >= 2 * VAD_FRAME_SAMPLES) {
                    var previous = 0f
                    var last = 0f
                    for (i in pcm.size - VAD_FRAME_SAMPLES until pcm.size) {
                        val before = pcm[i - VAD_FRAME_SAMPLES]
                        previous += before * before
                        last += pcm[i] * pcm[i]
                    }
                    // Require audible RMS and a 6 dB rise to avoid waiting on steady noise.
                    if (last > .02f * .02f * VAD_FRAME_SAMPLES && last > 4 * previous) return false
                }
                val tail = tailVad().apply { reset() }
                val frames = minOf(pcm.size, TAIL_SAMPLES) / VAD_FRAME_SAMPLES
                val frame = FloatArray(VAD_FRAME_SAMPLES)
                try {
                    for (n in frames downTo 1) {
                        val from = pcm.size - n * VAD_FRAME_SAMPLES
                        pcm.copyInto(frame, 0, from, from + VAD_FRAME_SAMPLES)
                        tail.acceptWaveform(frame)
                    }
                    return !tail.isSpeechDetected()
                } finally {
                    frame.fill(0f)
                    tail.reset()
                }
            }
        }
    }

    override fun embedding(samples: FloatArray): FloatArray? =
        if (music(samples)) null else voiceprint(samples)

    override fun quietReplies(samples: FloatArray, occupied: List<IntRange>): List<IntRange> {
        // Missing optional music weights must not trigger an uncheckable second pass.
        if (tagger == null && !taggingFiles.all { it.isFile }) return emptyList()
        // Once installed, a failed model must leave the original block available for retry.
        return QuietReplies.find(samples, occupied, ::probeReply) { window ->
            classify(checkNotNull(tagger()), window).also { scores ->
                check(scores.isNotEmpty() && scores.values.all { it in 0f..1f })
            }
        }
    }

    // A probe is independent of both the live stream and its pending tail. It must
    // never advance either detector, even when a clip spans two encrypted files.
    private fun probeReply(probe: FloatArray): List<IntRange> {
        val detector = replyVad ?: Vad(config = VadModelConfig(numThreads = 1,
            sileroVadModelConfig = SileroVadModelConfig(model = File(dir, "silero_vad.onnx").path,
                threshold = .65f, minSilenceDuration = .5f, windowSize = VAD_FRAME_SAMPLES,
                minSpeechDuration = 3f * VAD_FRAME_SAMPLES / SAMPLE_RATE, maxSpeechDuration = 5f)))
            .also { replyVad = it }
        val frame = FloatArray(VAD_FRAME_SAMPLES)
        try {
            detector.reset()
            for (start in probe.indices step frame.size) {
                val end = minOf(probe.size, start + frame.size)
                probe.copyInto(frame, 0, start, end)
                if (end - start < frame.size) frame.fill(0f, end - start)
                detector.acceptWaveform(frame)
            }
            detector.flush()
            return buildList {
                while (!detector.empty()) {
                    val span = detector.front()
                    try {
                        if (span.start in 0L until probe.size.toLong()) {
                            val end = minOf(probe.size.toLong(), span.start + span.samples.size)
                            add(span.start.toInt() until end.toInt())
                        }
                    } finally {
                        span.samples.fill(0f)
                        detector.pop()
                    }
                }
            }
        } finally {
            frame.fill(0f)
            detector.reset()
        }
    }

    /** VAD spans clamped to the recording, before any music or voiceprint decision. */
    internal fun spans(pcm: FloatArray): List<Pair<Int, FloatArray>> {
        val result = mutableListOf<Pair<Int, FloatArray>>()
        StreamingSpeech(detector()).use { stream ->
            stream.accept(pcm, 0, pcm.size) { result += it.start.toInt() to it.samples.copyOf() }
            stream.finish { result += it.start.toInt() to it.samples.copyOf() }
        }
        return result
    }
    override fun segments(pcm: FloatArray): List<VoiceSegment> = spans(pcm).mapNotNull { (start, samples) ->
        embedding(samples)?.let { VoiceSegment(start, samples, it) } ?: run { samples.fill(0f); null }
    }
    override fun transcribe(samples: FloatArray): String = recognize(samples).text

    override fun recognize(samples: FloatArray): SpeechRecognition {
        val asr = recognizer(); val stream = asr.createStream()
        return try {
            stream.acceptWaveform(samples, SAMPLE_RATE); asr.decode(stream)
            val result = asr.getResult(stream)
            senseVoiceRecognition(result.text, result.lang)
        } finally { stream.release() }
    }
    override fun finishTranscription() {
        recognizer?.release()
        recognizer = null
    }
    /** ONNX arenas retain their peak allocation until the session ends. */
    override fun finishAnalysis() {
        speaker?.release()
        speaker = null
        vad?.release()
        vad = null
        tailVad?.release()
        tailVad = null
        replyVad?.release()
        replyVad = null
        tagger?.release()
        tagger = null
    }
    internal val transcriberLoaded get() = recognizer != null
    internal val voiceprintLoaded get() = speaker != null
    internal val mainDetectorLoaded get() = vad != null
    override fun close() { finishAnalysis(); finishTranscription() }

    companion object {
        fun openRelistener(context: Context, dir: File, language: String): RelistenDecoder {
            val engine = LocalSpeechEngine(context, dir, language)
            try {
                engine.recognizer()
            } catch (error: Exception) {
                engine.close()
                throw error
            }
            return object : RelistenDecoder {
                override fun decode(samples: FloatArray) = engine.recognize(samples)
                override fun close() = engine.close()
            }
        }
    }
}
