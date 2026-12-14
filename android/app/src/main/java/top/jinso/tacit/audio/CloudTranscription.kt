package top.jinso.tacit.audio

import kotlinx.coroutines.Dispatchers
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.EmptyCoroutineContext

internal class TranscriptionPreset(data: JSONObject) {
    val id = data.getString("id")
    val label = data.getString("label")
    val englishLabel = data.getString("label_en")
    val workspacePlaceholder = data.optString("workspace_placeholder").takeIf(String::isNotEmpty)
    val base = data.getString("base_url")
    val model = data.getString("model")
    val keyUrl = data.optString("key_url").takeIf(String::isNotEmpty)
    val chatAudio = data.getString("protocol") == "chat-input-audio"
    val maxSeconds = data.getInt("max_seconds")
    val maxBytes = data.getInt("max_bytes")
}

internal val transcriptionPresets: List<TranscriptionPreset> by lazy {
    val catalog = JSONArray(TRANSCRIPTION_PRESETS_JSON)
    List(catalog.length()) { TranscriptionPreset(catalog.getJSONObject(it)) }
}

private val workspaceId = Regex("[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")
private val numericHost = Regex("[0-9.]+|\\[[0-9a-fA-F:]+]")
private val providerTag = Regex("<\\|[^<>]*\\|>")

internal data class TranscriptionSettings(
    val cloud: Boolean = false,
    val provider: String = transcriptionPresets.first().id,
    val workspace: String = "",
    val base: String = "",
    val model: String = "",
    val key: String = "",
    val quality: String = "fast",
) {
    val precise get() = !cloud && quality == "precise"
    val preset get() = transcriptionPresets.firstOrNull { it.id == provider }

    // For a registered service, settings can only supply the registered address's workspace placeholder.
    fun serviceBase(): String {
        val service = preset ?: return ""
        val placeholder = service.workspacePlaceholder
        if (placeholder == null) return service.base.ifEmpty { base.trim() }
        return workspace.trim().takeIf(workspaceId::matches)?.let { service.base.replace(placeholder, it) }.orEmpty()
    }

    fun target(): TranscriptionTarget? {
        if (!cloud || key.isBlank() || key.any(Char::isISOControl)) return null
        val service = preset ?: return null
        val modelName = service.model.ifEmpty { model.trim() }
        if (modelName.isEmpty() || modelName.any(Char::isISOControl)) return null
        val base = serviceBase().trimEnd('/')
        val uri = try { URI(base) } catch (_: URISyntaxException) { return null }
        val host = uri.host ?: return null
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null ||
            (uri.port != -1 && uri.port !in 1..65535)) return null
        // Match the phone's existing model setting: HTTPS off the local network.
        if (uri.scheme != "https" && (uri.scheme != "http" || !localTranscriptionHost(host))) return null
        val path = if (service.chatAudio) "/chat/completions" else "/audio/transcriptions"
        return TranscriptionTarget(URI(base + path).toURL(), modelName, key, service.chatAudio,
            service.maxSeconds, service.maxBytes)
    }

    // Only Vault writes this value, to its encrypted database.
    fun vaultJson(): JSONObject = JSONObject().put("cloud", cloud).put("provider", provider).put("quality", quality)
        .put("workspace", workspace).put("base", base).put("model", model)
        .apply { if (key.isNotBlank()) put("key", key) }

    override fun toString() = "TranscriptionSettings"

    companion object {
        fun fromVault(data: JSONObject) = TranscriptionSettings(
            data.optBoolean("cloud"), data.optString("provider", transcriptionPresets.first().id),
            data.optString("workspace"), data.optString("base"), data.optString("model"), data.optString("key"), data.optString("quality", "fast"),
        )
    }
}

private fun localTranscriptionHost(host: String): Boolean {
    if (host.equals("localhost", ignoreCase = true) || host.endsWith(".local", ignoreCase = true)) return true
    if (!numericHost.matches(host)) return false
    val address = try { InetAddress.getByName(host.trim('[', ']')) } catch (_: IOException) { return false }
    return address.isLoopbackAddress || address.isSiteLocalAddress || address.isLinkLocalAddress
}

internal data class TranscriptionTarget(
    val url: URL,
    val model: String,
    val key: String,
    val chatAudio: Boolean,
    val maxSeconds: Int,
    val maxBytes: Int,
) {
    override fun toString() = "TranscriptionTarget"
}

internal enum class CloudTranscriptionError(val code: String) {
    KEY("key"), BUSY("busy"), SERVER("server"), RESPONSE("response"), NETWORK("network"),
}

internal sealed interface CloudTranscriptionResult {
    data class Text(val text: String) : CloudTranscriptionResult
    data class Failed(val kind: CloudTranscriptionError) : CloudTranscriptionResult
}

private const val WAV_HEADER_BYTES = 44
private const val MAX_RESPONSE_BYTES = 1024 * 1024

private fun transcriptionWav(samples: FloatArray): ByteArray =
    ByteBuffer.allocate(WAV_HEADER_BYTES + samples.size * 2).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".toByteArray()).putInt(capacity() - 8).put("WAVEfmt ".toByteArray())
        putInt(16).putShort(1).putShort(1).putInt(SAMPLE_RATE).putInt(SAMPLE_RATE * 2)
        putShort(2).putShort(16).put("data".toByteArray()).putInt(samples.size * 2)
        for (sample in samples) putShort((sample * 32768).toInt().coerceIn(-32768, 32767).toShort())
    }.array()

// At most one audio worker and one settings test can wait for the network at a time. Abandoned calls
// cannot build up behind a stalled socket. The caller's deadline also covers writes and DNS.
private val transcriptionRequests = ThreadPoolExecutor(
    0, 2, 30, TimeUnit.SECONDS, SynchronousQueue(),
) { work -> Thread(work, "tacit-cloud-transcription").apply { isDaemon = true } }

internal class CloudTranscriptionClient(
    private val timeoutMs: Int = 30_000,
    private val open: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
) {
    fun transcribe(target: TranscriptionTarget, samples: FloatArray): CloudTranscriptionResult? {
        if (samples.size > target.maxSeconds.toLong() * SAMPLE_RATE ||
            WAV_HEADER_BYTES + samples.size * 2L > target.maxBytes) return null
        return request(target, transcriptionWav(samples))
    }

    fun test(target: TranscriptionTarget): CloudTranscriptionResult = request(target, transcriptionWav(FloatArray(SAMPLE_RATE)))

    private fun request(target: TranscriptionTarget, wav: ByteArray): CloudTranscriptionResult {
        val active = AtomicReference<HttpURLConnection>()
        val task = try {
            transcriptionRequests.submit<CloudTranscriptionResult> {
                try {
                    val connection = open(target.url)
                    active.set(connection)
                    try {
                        if (Thread.currentThread().isInterrupted) failed(CloudTranscriptionError.NETWORK)
                        else post(connection, target, wav)
                    } finally {
                        active.getAndSet(null)?.disconnect()
                    }
                } finally {
                    wav.fill(0)
                }
            }
        } catch (_: RejectedExecutionException) {
            wav.fill(0)
            return failed(CloudTranscriptionError.NETWORK)
        }
        fun stop() {
            task.cancel(true)
            // Disconnect off the audio worker. Some HTTP implementations synchronize this with I/O.
            active.getAndSet(null)?.let { connection ->
                Dispatchers.IO.dispatch(EmptyCoroutineContext, Runnable { connection.disconnect() })
            }
        }
        return try {
            task.get(timeoutMs.toLong(), TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            stop()
            failed(CloudTranscriptionError.NETWORK)
        } catch (e: InterruptedException) {
            stop()
            throw e
        } catch (e: ExecutionException) {
            if (e.cause is Error) throw e.cause as Error
            failed(CloudTranscriptionError.NETWORK)
        }
    }

    private fun post(connection: HttpURLConnection, target: TranscriptionTarget, wav: ByteArray): CloudTranscriptionResult {
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        connection.connectTimeout = timeoutMs
        connection.readTimeout = timeoutMs
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Authorization", "Bearer ${target.key}")
        if (target.chatAudio) writeChatAudio(connection, target.model, wav)
        else writeMultipart(connection, target.model, wav)

        when (connection.responseCode) {
            in 200..299 -> Unit
            401, 403 -> return failed(CloudTranscriptionError.KEY)
            429 -> return failed(CloudTranscriptionError.BUSY)
            in 500..599 -> return failed(CloudTranscriptionError.SERVER)
            else -> return failed(CloudTranscriptionError.RESPONSE)
        }
        val raw = connection.inputStream.use { input ->
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (out.size() + count > MAX_RESPONSE_BYTES) return failed(CloudTranscriptionError.RESPONSE)
                out.write(buffer, 0, count)
            }
            out.toString(Charsets.UTF_8.name())
        }
        return try {
            val tokens = JSONTokener(raw)
            val json = tokens.nextValue() as? JSONObject ?: return failed(CloudTranscriptionError.RESPONSE)
            if (tokens.nextClean() != '\u0000') return failed(CloudTranscriptionError.RESPONSE)
            val content = if (target.chatAudio) json.getJSONArray("choices").getJSONObject(0)
                .getJSONObject("message").get("content") else json.get("text")
            if (content !is String) return failed(CloudTranscriptionError.RESPONSE)
            CloudTranscriptionResult.Text(content.replace(providerTag, "").trim())
        } catch (_: JSONException) {
            failed(CloudTranscriptionError.RESPONSE)
        }
    }

    private fun writeChatAudio(connection: HttpURLConnection, model: String, wav: ByteArray) {
        val audio = "data:audio/wav;base64," + Base64.getEncoder().encodeToString(wav)
        val content = JSONObject().put("type", "input_audio").put("input_audio", JSONObject().put("data", audio))
        val message = JSONObject().put("role", "user").put("content", JSONArray().put(content))
        val body = JSONObject().put("model", model).put("stream", false).put("messages", JSONArray().put(message))
            .put("asr_options", JSONObject().put("enable_itn", false)).toString().toByteArray()
        connection.setRequestProperty("Content-Type", "application/json")
        connection.setFixedLengthStreamingMode(body.size)
        try {
            connection.outputStream.use { it.write(body) }
        } finally {
            body.fill(0)
        }
    }

    private fun writeMultipart(connection: HttpURLConnection, model: String, wav: ByteArray) {
        val boundary = UUID.randomUUID().toString()
        val prefix = ("--$boundary\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n$model\r\n" +
            "--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\n" +
            "Content-Type: audio/wav\r\n\r\n").toByteArray()
        val suffix = "\r\n--$boundary--\r\n".toByteArray()
        connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        connection.setFixedLengthStreamingMode(prefix.size + wav.size + suffix.size)
        connection.outputStream.use {
            it.write(prefix)
            it.write(wav)
            it.write(suffix)
        }
    }

    private fun failed(kind: CloudTranscriptionError) = CloudTranscriptionResult.Failed(kind)
}

internal class CloudSpeechEngine(
    private val local: SpeechEngine,
    private val target: () -> TranscriptionTarget?,
    private val client: CloudTranscriptionClient,
    private val logFailure: (String) -> Unit,
) : SpeechEngine by local {
    private val counts = mutableMapOf<CloudTranscriptionError, Int>()

    override fun transcribe(samples: FloatArray): String =
        transcribe(samples) { SpeechRecognition(local.transcribe(samples)) }.text

    override fun recognize(samples: FloatArray): SpeechRecognition = transcribe(samples) { local.recognize(samples) }

    private fun transcribe(samples: FloatArray, fallback: () -> SpeechRecognition): SpeechRecognition {
        when (val result = target()?.let { client.transcribe(it, samples) }) {
            is CloudTranscriptionResult.Text -> return SpeechRecognition(result.text)
            is CloudTranscriptionResult.Failed -> {
                val count = counts.getOrDefault(result.kind, 0) + 1
                counts[result.kind] = count
                logFailure("${result.kind.code} count=$count")
            }
            null -> Unit
        }
        return fallback()
    }
}
