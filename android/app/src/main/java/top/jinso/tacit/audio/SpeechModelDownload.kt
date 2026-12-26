package top.jinso.tacit.audio

import top.jinso.tacit.i18n.UiMessage
import top.jinso.tacit.R
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.File
import java.io.InputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletionException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

internal data class SpeechModelResource(
    val path: String, val url: String, val bytes: Long, val sha256: String,
    /** Additional candidates. Catalog order breaks ties and determines the order of failed probes. */
    val fallbackUrls: List<String> = emptyList(),
    /** Upstream re-exports verified to behave the same, as (bytes, sha256). */
    val alternates: List<Pair<Long, String>> = emptyList()
) {
    val maxBytes get() = alternates.maxOfOrNull { it.first }?.coerceAtLeast(bytes) ?: bytes
    fun acceptsSize(size: Long) = size == bytes || alternates.any { it.first == size }
    fun accepts(size: Long, hash: String) = (size == bytes && hash == sha256) || alternates.any { it.first == size && it.second == hash }
}

/** The four artifacts and hashes specified in docs/contracts.md; no archive or extra fp32 model download. */
internal object SpeechModelCatalog {
    /** Exact copies others uploaded to ModelScope, pinned to a commit; hashes still decide, other sources remain. */
    private const val modelScopeRoot = "https://www.modelscope.cn/models"
    private const val modelScope = "$modelScopeRoot/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/73eca476"
    private const val sense = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07"
    private const val release = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
    /** Unmodified copies on our own release so an upstream re-upload cannot block new installs. */
    const val mirror = "https://github.com/JinSooo/tacit/releases/download/models-v1"
    private const val speaker = "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
    val resources = listOf(
        SpeechModelResource("sense-voice/model.int8.onnx", "$modelScope/model.int8.onnx", 239233841,
            "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51", listOf("$mirror/sense-voice-model.int8.onnx", "$sense/model.int8.onnx")),
        SpeechModelResource("sense-voice/tokens.txt", "$modelScope/tokens.txt", 315894,
            "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc", listOf("$mirror/sense-voice-tokens.txt", "$sense/tokens.txt")),
        SpeechModelResource("silero_vad.onnx", "$mirror/silero_vad.onnx", 643854,
            "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6", listOf("$modelScopeRoot/xnnehang/k2-fsa-silero-vad/resolve/e64bab14/silero_vad.onnx", "$release/asr-models/silero_vad.onnx")),
        // Upstream re-exported this file on 2026-11-19; both versions give identical embeddings (cosine 1.000000).
        SpeechModelResource(speaker, "$mirror/$speaker", 39593761,
            "1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b", listOf("$modelScopeRoot/zyaztec/sherpa-onnx-3dspeaker-eres2net-base-sv-zh-cn/resolve/5766f8a5/$speaker",
                "$release/speaker-recongition-models/$speaker"),
            alternates = listOf(39593762L to "f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498"))
    )
    val totalBytes = resources.sumOf { it.bytes }

    /** Optional music detector: without it recording works as before, it just cannot drop songs played elsewhere. */
    const val taggingFolder = "sherpa-onnx-ced-tiny-audio-tagging-2024-04-19"
    private const val taggingModelScope = "$modelScopeRoot/k2-fsa/$taggingFolder/resolve/34887f24"
    // GitHub archive fallback when direct ModelScope downloads are unavailable.
    val taggingArchive = SpeechModelResource("audio-tagging.tar.bz2",
        "$mirror/$taggingFolder.tar.bz2", 28531989,
        "84baf315b57d61aa69480c4fee878dab54cbc7be3e877db334e65d8b087e23c3", listOf("$release/audio-tagging-models/$taggingFolder.tar.bz2"))
    val tagging = listOf(
        SpeechModelResource("audio-tagging/model.int8.onnx", "$taggingModelScope/model.int8.onnx", 6133417,
            "73aa22e783115f6a4ae169b36089907e07d0fd44795595eddea9c1bfc74cc945"),
        SpeechModelResource("audio-tagging/class_labels_indices.csv", "$taggingModelScope/class_labels_indices.csv", 14675,
            "cdd1049833c4b86127c2773ac0d14a2754b6a6d0d1798002ed5c66e699708429"),
    )
}

/** Fetches the music detector directly from ModelScope (~6 MB) or falls back to the GitHub archive, placing both verified files under `dir/audio-tagging` in one rename. */
internal fun installTagging(dir: File, cancellation: ModelDownloadCancellation = ModelDownloadCancellation()) =
    installTaggingWith(dir, SpeechModelCatalog.tagging, SpeechModelDownload(listOf(SpeechModelCatalog.taggingArchive)),
        cancellation, direct = SpeechModelDownload(SpeechModelCatalog.tagging))

internal fun installTaggingWith(dir: File, files: List<SpeechModelResource>, download: SpeechModelDownload,
    cancellation: ModelDownloadCancellation = ModelDownloadCancellation(),
    direct: SpeechModelDownload? = null) {
    // A process killed mid-download skips the finally below; only this unique worker stages inside dir.
    dir.listFiles()?.filter { it.isDirectory && Regex("[a-f0-9-]{36}").matches(it.name) }?.forEach { it.deleteRecursively() }
    if (direct != null) {
        try {
            val staged = direct.prepare(dir, cancellation) { _, _ -> }
            try {
                val unpacked = File(staged, "audio-tagging")
                require(files.all { File(staged, it.path).isFile }) { "音乐识别模型文件不完整" }
                val target = File(dir, "audio-tagging")
                target.deleteRecursively()
                check(unpacked.renameTo(target)) { "音乐识别模型保存失败" }
                return
            } finally { staged.deleteRecursively() }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Throwable) {
            // Fall back to the archive download when the direct ModelScope copy is unreachable or changes.
        }
    }
    val work = download.prepare(dir, cancellation) { _, _ -> }
    try {
        val unpacked = File(work, "audio-tagging").apply { mkdirs() }
        val wanted = files.associateBy { "${SpeechModelCatalog.taggingFolder}/${File(it.path).name}" }
        val seen = mutableSetOf<String>()
        TarArchiveInputStream(BZip2CompressorInputStream(File(work, SpeechModelCatalog.taggingArchive.path).inputStream().buffered())).use { tar ->
            while (true) {
                cancellation.check()
                val entry = tar.nextEntry ?: break
                val resource = wanted[entry.name] ?: continue
                require(entry.isFile && !entry.isSymbolicLink && !entry.isLink && entry.size == resource.bytes && seen.add(entry.name)) {
                    "音乐识别模型压缩包格式不符"
                }
                SpeechModelDownload.copyVerified(tar, File(unpacked, File(resource.path).name), resource, cancellation) { }
            }
        }
        require(seen == wanted.keys) { "音乐识别模型文件不完整" }
        val target = File(dir, "audio-tagging")
        target.deleteRecursively()
        check(unpacked.renameTo(target)) { "音乐识别模型保存失败" }
    } finally { work.deleteRecursively() }
}

/** Only model errors with deliberately authored copy are shown verbatim. */
internal class SpeechModelProblem(val label: Int, val argument: String? = null) : IllegalArgumentException()

internal sealed interface SpeechModelTarget {
    data object Base : SpeechModelTarget
    data object Acceleration : SpeechModelTarget
    data object Precise : SpeechModelTarget
    data class Recording(val roots: Set<String>) : SpeechModelTarget
}

enum class SpeechPreparationPhase { IDLE, DOWNLOADING, VALIDATING, IMPORTING, APPLYING, READY, CANCELLED, ERROR }
internal data class SpeechPreparationState(
    val phase: SpeechPreparationPhase = SpeechPreparationPhase.IDLE,
    val receivedBytes: Long = 0,
    val totalBytes: Long = SpeechModelCatalog.totalBytes,
    val message: UiMessage? = null,
    val cancelling: Boolean = false,
    /** A folder import failed: trying again means the download, so the action names its size. */
    val importFailed: Boolean = false,
    val target: SpeechModelTarget = SpeechModelTarget.Base,
) {
    val busy get() = when (phase) {
        SpeechPreparationPhase.DOWNLOADING, SpeechPreparationPhase.VALIDATING,
        SpeechPreparationPhase.IMPORTING, SpeechPreparationPhase.APPLYING -> true
        else -> false
    }
    val preparingBase get() = target == SpeechModelTarget.Base && busy
    val canCancel get() = !cancelling &&
        (phase == SpeechPreparationPhase.DOWNLOADING || phase == SpeechPreparationPhase.VALIDATING)

    internal fun finished(error: Throwable?): SpeechPreparationState {
        var cause = error
        while (cause is ExecutionException || cause is CompletionException) cause = cause.cause
        if (cancelling) cause = CancellationException()
        val phase = when (cause) {
            null -> SpeechPreparationPhase.READY
            is CancellationException -> SpeechPreparationPhase.CANCELLED
            else -> SpeechPreparationPhase.ERROR
        }
        val message = when (cause) {
            null -> null
            is CancellationException -> UiMessage(R.string.model_cancelled)
            is java.net.SocketTimeoutException -> UiMessage(R.string.model_download_timeout)
            is java.net.UnknownHostException, is java.net.ConnectException ->
                UiMessage(if (target == SpeechModelTarget.Base) R.string.model_download_unreachable else R.string.model_download_network)
            is SecurityException ->
                UiMessage(if (target == SpeechModelTarget.Base) R.string.model_download_no_permission else R.string.model_download_network)
            is SpeechModelProblem -> UiMessage(cause.label, cause.argument)
            else -> UiMessage(when (target) {
                SpeechModelTarget.Precise -> R.string.asr_unavailable
                is SpeechModelTarget.Recording -> R.string.asr_failed
                else -> R.string.model_preparation_failed
            })
        }
        return copy(phase = phase, message = message, cancelling = false,
            importFailed = phase == SpeechPreparationPhase.ERROR && this.phase == SpeechPreparationPhase.IMPORTING)
    }
}

/** Cancellation and pointer commit share a lock, so an accepted cancellation can never activate. */
internal class ModelDownloadCancellation {
    @Volatile private var cancelled = false
    private var committed = false
    private var connection: HttpURLConnection? = null
    fun check() { if (cancelled) throw CancellationException("模型下载已取消") }
    @Synchronized fun attach(value: HttpURLConnection?) { check(); connection = value }
    fun cancel(): Boolean {
        val active = synchronized(this) {
            if (committed || cancelled) return false
            cancelled = true
            connection
        }
        // disconnect may wait on a socket; never block the UI thread.
        if (active != null) CompletableFuture.runAsync { active.disconnect() }
        return true
    }
    @Synchronized fun commit(action: () -> Unit) { check(); action(); committed = true }
}

internal fun rankModelSources(sources: List<String>, probeAll: (List<String>) -> Map<String, Double>): List<String> {
    val hosts = sources.mapNotNull { runCatching { URI(it).host?.lowercase() }.getOrNull() }.toSet()
    if (hosts.size < 2) return sources
    val speeds = probeAll(sources)
    return sources.sortedByDescending { speeds[it]?.takeIf { speed -> speed.isFinite() && speed > 0 } ?: 0.0 }
}

/** Only anonymous HTTPS GETs of the fixed model URLs. Never receives audio, records or credentials. */
internal class SpeechModelDownload(
    private val resources: List<SpeechModelResource> = SpeechModelCatalog.resources,
    private val pause: (Long) -> Unit = Thread::sleep,
    private val sourceProbes: ((List<String>, Long, ModelDownloadCancellation) -> Map<String, Double>)? = null,
    private val openConnection: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection }
) {
    fun prepare(root: File, cancellation: ModelDownloadCancellation, progress: (Long, String) -> Unit): File =
        prepare(root, cancellation, {}, progress)

    fun prepare(root: File, cancellation: ModelDownloadCancellation, onStage: (File) -> Unit,
                progress: (Long, String) -> Unit): File {
        cancellation.check()
        if (root.usableSpace < resources.sumOf { it.maxBytes } + 32L * 1024 * 1024) throw SpeechModelProblem(R.string.model_storage)
        val stage = File(root, UUID.randomUUID().toString())
        if (!stage.mkdirs()) throw SpeechModelProblem(R.string.model_storage_write)
        try {
            onStage(stage)
            var received = 0L
            for (resource in resources) {
                cancellation.check()
                progress(received, resource.path)
                val target = File(stage, resource.path).apply { parentFile!!.mkdirs() }
                transfer(resource, target, cancellation) { count -> progress(received + count, resource.path) }
                received += resource.bytes
            }
            cancellation.check()
            return stage
        } catch (error: Throwable) {
            stage.deleteRecursively()
            cancellation.check()
            throw error
        }
    }

    /** Tries measured sources first, then keeps any unmeasured sources as fallbacks. */
    private fun transfer(resource: SpeechModelResource, target: File, cancellation: ModelDownloadCancellation,
        progress: (Long) -> Unit) {
        var failure: Throwable? = null
        val sources = rankModelSources(listOf(resource.url) + resource.fallbackUrls) {
            (sourceProbes ?: ::measureSources)(it, minOf(resource.bytes, 1_048_576L), cancellation)
        }
        for (source in sources) {
            cancellation.check()
            for (attempt in 0..3) {
                try {
                    return transferFrom(source, resource, target, cancellation, progress)
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    cancellation.check()
                    failure = error
                    val retry = error is IOException && error !is javax.net.ssl.SSLException ||
                        error is SpeechModelProblem && error.label == R.string.model_download_incomplete
                    if (!retry || attempt == 3) break
                    repeat(5 shl attempt) {
                        cancellation.check()
                        pause(100)
                    }
                }
            }
            target.delete()
            progress(0)
        }
        val error = failure
        throw if (error is RetryableHttpStatus) SpeechModelProblem(R.string.model_download_failed)
            else error ?: SpeechModelProblem(R.string.model_download_failed)
    }

    private class RetryableHttpStatus : IOException()

    private fun transferFrom(source: String, resource: SpeechModelResource, target: File, cancellation: ModelDownloadCancellation,
        progress: (Long) -> Unit) {
        val offset = target.length()
        fetch(source, if (offset > 0) "bytes=$offset-" else null, cancellation,
            timeout = { 15_000 }, attach = cancellation::attach) { connection, status ->
            if (status == 408 || status == 429 || status in 500..599) throw RetryableHttpStatus()
            if (status != 200 && status != 206) throw SpeechModelProblem(R.string.model_download_failed)
            receive(connection, status, offset, resource, target, cancellation, progress)
        }
    }

    private fun measureSources(sources: List<String>, bytes: Long, cancellation: ModelDownloadCancellation): Map<String, Double> {
        val pool = Executors.newFixedThreadPool(sources.size)
        val probes = ExecutorCompletionService<Pair<String, Double?>>(pool)
        val active = java.util.concurrent.ConcurrentHashMap.newKeySet<HttpURLConnection>()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
        try {
            sources.forEach { source ->
                probes.submit {
                    source to runCatching { measureSource(source, bytes, deadline, cancellation, active) }.getOrNull()
                }
            }
            val speeds = mutableMapOf<String, Double>()
            var pending = sources.size
            while (pending > 0) {
                cancellation.check()
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0) break
                val complete = probes.poll(minOf(remaining, TimeUnit.MILLISECONDS.toNanos(100)), TimeUnit.NANOSECONDS)
                    ?: continue
                val (source, speed) = complete.get()
                if (speed != null) speeds[source] = speed
                pending--
            }
            return speeds
        } finally {
            pool.shutdownNow()
            // Disconnect off the model worker, so a timed-out socket cannot delay the full download.
            active.forEach { connection -> CompletableFuture.runAsync { connection.disconnect() } }
        }
    }

    private fun measureSource(source: String, bytes: Long, deadline: Long, cancellation: ModelDownloadCancellation,
        active: MutableSet<HttpURLConnection>): Double? {
        val started = System.nanoTime()
        fun remainingMillis(): Int {
            val remaining = deadline - System.nanoTime()
            if (remaining <= 0 || Thread.currentThread().isInterrupted) throw java.net.SocketTimeoutException()
            return TimeUnit.NANOSECONDS.toMillis(remaining).toInt().coerceAtLeast(1)
        }
        return fetch(source, "bytes=0-${bytes - 1}", cancellation, timeout = ::remainingMillis,
            attach = { if (it != null) active.add(it) }, detach = { active.remove(it) }) { connection, status ->
            val range = CONTENT_RANGE.matchEntire(connection.getHeaderField("Content-Range").orEmpty())
            val validRange = range != null && range.groupValues[1] == "0" &&
                range.groupValues[2].toLongOrNull() == bytes - 1 &&
                (range.groupValues[3].toLongOrNull() ?: 0) >= bytes
            if (status != 200 && (status != 206 || !validRange)) return@fetch null
            connection.inputStream.use { input ->
                val buffer = ByteArray(65_536)
                var received = 0L
                while (received < bytes) {
                    cancellation.check()
                    remainingMillis()
                    val n = input.read(buffer, 0, minOf(bytes - received, buffer.size.toLong()).toInt())
                    if (n < 0) return@fetch null
                    received += n
                }
            }
            remainingMillis()
            bytes.toDouble() / (System.nanoTime() - started).coerceAtLeast(1)
        }
    }

    private fun <T> fetch(source: String, range: String?, cancellation: ModelDownloadCancellation, timeout: () -> Int,
        attach: (HttpURLConnection?) -> Unit, detach: (HttpURLConnection) -> Unit = { attach(null) },
        response: (HttpURLConnection, Int) -> T): T {
        var url = try { URL(source) } catch (_: java.net.MalformedURLException) { throw SpeechModelProblem(R.string.model_download_network) }
        repeat(6) {
            if (url.protocol != "https" || url.userInfo != null) throw SpeechModelProblem(R.string.model_download_network)
            cancellation.check()
            val connection = openConnection(url)
            try {
                connection.instanceFollowRedirects = false
                connection.connectTimeout = timeout()
                connection.readTimeout = timeout()
                connection.useCaches = false
                connection.requestMethod = "GET"
                connection.setRequestProperty("Accept-Encoding", "identity")
                if (range != null) connection.setRequestProperty("Range", range)
                attach(connection)
                val status = connection.responseCode
                if (status !in listOf(301, 302, 303, 307, 308)) return response(connection, status)
                val location = connection.getHeaderField("Location") ?: throw SpeechModelProblem(R.string.model_download_network)
                url = try { URL(url, location) }
                catch (_: java.net.MalformedURLException) { throw SpeechModelProblem(R.string.model_download_network) }
            } finally {
                try { connection.disconnect() } finally {
                    // Do not mask the transfer error if the caller just cancelled.
                    runCatching { detach(connection) }
                }
            }
        }
        throw SpeechModelProblem(R.string.model_download_network)
    }

    private fun receive(connection: HttpURLConnection, status: Int, offset: Long, resource: SpeechModelResource,
        target: File, cancellation: ModelDownloadCancellation, progress: (Long) -> Unit) {
        val length = connection.contentLengthLong
        var total = 0L
        var expected = length
        var end = if (length < 0) resource.maxBytes else length
        if (status == 206) {
            val range = CONTENT_RANGE.matchEntire(connection.getHeaderField("Content-Range").orEmpty())
            val start = range?.groupValues?.get(1)?.toLongOrNull()
            val last = range?.groupValues?.get(2)?.toLongOrNull()
            val size = range?.groupValues?.get(3)?.toLongOrNull()
            if (offset == 0L || start != offset || last == null || size == null || !resource.acceptsSize(size) ||
                last !in offset until size || (length >= 0 && length != last - offset + 1)) {
                throw SpeechModelProblem(R.string.model_size_invalid)
            }
            total = offset
            expected = size
            end = last + 1
        } else if (length >= 0 && !resource.acceptsSize(length)) {
            throw SpeechModelProblem(R.string.model_size_invalid)
        }
        // A server may ignore Range and reply with the full file. Overwrite rather than append that response.
        connection.inputStream.use { input ->
            FileOutputStream(target, status == 206).use { output ->
                if (offset != total) progress(total)
                val buffer = ByteArray(65536)
                while (true) {
                    cancellation.check()
                    val n = input.read(buffer)
                    if (n < 0) break
                    cancellation.check()
                    total += n
                    if (total > end) throw SpeechModelProblem(R.string.model_size_invalid)
                    output.write(buffer, 0, n)
                    progress(total)
                }
                if (total < expected || !resource.acceptsSize(total)) {
                    throw SpeechModelProblem(R.string.model_download_incomplete)
                }
                cancellation.check()
                output.fd.sync()
            }
        }
        val digest = MessageDigest.getInstance("SHA-256")
        target.inputStream().use { input ->
            val buffer = ByteArray(65536)
            while (true) {
                cancellation.check()
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        val hash = digest.digest().joinToString("") { "%02x".format(it) }
        if (!resource.accepts(total, hash)) throw SpeechModelProblem(R.string.model_checksum_failed)
    }

    companion object {
        private val CONTENT_RANGE = Regex("bytes ([0-9]+)-([0-9]+)/([0-9]+)")

        internal fun copyVerified(input: InputStream, target: File, resource: SpeechModelResource,
            cancellation: ModelDownloadCancellation, progress: (Long) -> Unit) {
            val digest = MessageDigest.getInstance("SHA-256")
            var total = 0L
            target.outputStream().use { output ->
                val buffer = ByteArray(65536)
                while (true) {
                    cancellation.check()
                    val n = input.read(buffer)
                    if (n < 0) break
                    cancellation.check()
                    total += n
                    if (total > resource.maxBytes) throw SpeechModelProblem(R.string.model_size_invalid)
                    digest.update(buffer, 0, n)
                    output.write(buffer, 0, n)
                    progress(total)
                }
                if (!resource.acceptsSize(total)) throw SpeechModelProblem(
                    if (total < resource.maxBytes) R.string.model_download_incomplete else R.string.model_size_invalid)
                val hash = digest.digest().joinToString("") { "%02x".format(it) }
                if (!resource.accepts(total, hash)) throw SpeechModelProblem(R.string.model_checksum_failed)
                cancellation.check()
                output.fd.sync()
            }
        }
    }
}

/** Shared by production installation and rollback tests. Native load must finish before commit. */
internal fun activatePreparedSpeechModels(stage: File, cancellation: ModelDownloadCancellation,
    validate: (File) -> Unit, activate: (File) -> Unit): File {
    try {
        cancellation.check()
        validate(stage)
        cancellation.commit { activate(stage) }
        return stage
    } catch (error: Throwable) {
        stage.deleteRecursively()
        throw error
    }
}

/** The audio worker serializes model replacement with transcription. The microphone service keeps capturing. */
internal fun replaceSpeechEngine(closeEngine: () -> Unit, resumeProcessing: () -> Unit, install: () -> Any?) {
    try {
        closeEngine()
        install()
    } finally {
        // On failure or cancellation the previous model is still active and can drain queued recordings.
        resumeProcessing()
    }
}
