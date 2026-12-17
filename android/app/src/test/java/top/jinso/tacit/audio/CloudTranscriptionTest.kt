package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.io.InputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Proxy
import java.net.URL
import java.util.Base64
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class CloudTranscriptionTest {
    private val fixture = JSONObject(File("../../schema/fixtures/transcription-requests.json").readText())
    private val audio = fixture.getJSONObject("audio")
    private val pcm = audio.getJSONArray("pcm16").let { data -> FloatArray(data.length()) { data.getInt(it) / 32768f } }
    private val wav = Base64.getDecoder().decode(audio.getString("wav_base64"))
    private val key = "sk-synthetic"
    private val settings = TranscriptionSettings(
        cloud = true, provider = "openai-compatible", base = "https://synthetic.example/v1",
        model = "whisper-synthetic", key = key,
    )

    @Test fun requestsMatchEverySharedFixture() {
        val requests = fixture.getJSONArray("requests")
        for (index in 0 until requests.length()) {
            val spec = requests.getJSONObject(index)
            val name = spec.getString("name")
            val expect = spec.getJSONObject("expect")
            val config = settings.copy(
                provider = spec.getString("preset"),
                base = spec.getString("base_url"),
                workspace = "ws-synthetic-42",
                model = spec.getString("model"),
            )
            Server(spec.getJSONObject("response").toString()).use { server ->
                val urls = mutableListOf<String>()
                val client = server.client(onOpen = { urls += it.toExternalForm() })
                assertEquals(name, CloudTranscriptionResult.Text(spec.getString("text")),
                    client.transcribe(requireNotNull(config.target()) { name }, pcm))
                assertEquals(name, listOf(expect.getString("url")), urls)
                val request = server.request()
                assertEquals(name, expect.getString("method"), request.method)
                assertEquals(name, URL(expect.getString("url")).path, request.path)
                assertEquals(name, expect.getString("authorization"), request.authorization)
                if (expect.has("json")) {
                    assertEquals(name, expect.getString("content_type"), request.contentType.substringBefore(';'))
                    val json = JSONObject(request.body.toString(Charsets.UTF_8))
                    assertEquals(name, jsonValue(expect.getJSONObject("json")), jsonValue(json))
                    val data = json.getJSONArray("messages").getJSONObject(0).getJSONArray("content")
                        .getJSONObject(0).getJSONObject("input_audio").getString("data")
                    assertArrayEquals(name, wav, Base64.getDecoder().decode(data.substringAfter(',')))
                } else {
                    assertTrue(name, request.contentType.startsWith("multipart/form-data; boundary="))
                    val parts = multipartParts(request)
                    val fields = expect.getJSONObject("multipart")
                    val file = fields.getJSONObject("file")
                    assertEquals(name, setOf("model", "file"), parts.keys)
                    assertEquals(name, fields.getString("model"), parts.getValue("model").second)
                    val (headers, bytes) = parts.getValue("file")
                    assertTrue(name, headers.contains("filename=\""+file.getString("filename")+"\""))
                    assertTrue(name, headers.contains("Content-Type: "+file.getString("content_type")))
                    assertArrayEquals(name, wav, bytes.toByteArray(Charsets.ISO_8859_1))
                }
            }
        }
    }

    @Test fun everySharedFailureFallsBackAndOnlyLogsCategoryAndCount() {
        val failures = fixture.getJSONArray("failures")
        for (index in 0 until failures.length()) {
            val failure = failures.getJSONObject(index)
            val body = failure.optString("raw", failure.optJSONObject("body")?.toString().orEmpty())
            Server(body, failure.getInt("status")).use { server ->
                expectFallback(server.client(), failure.getString("kind"))
                assertEquals("Bearer $key", server.request().authorization)
            }
        }
    }

    @Test fun providerBodyContainingTheKeyIsNeverLogged() {
        Server("""{"error":"$key"}""", 401).use { server ->
            expectFallback(server.client(), "key")
            assertEquals("Bearer $key", server.request().authorization)
        }
    }

    @Test fun wholeRequestTimeoutFallsBackEvenWhenServerKeepsSending() {
        Server("""{"text":"cloud"}""", drip = true).use { server ->
            expectFallback(server.client(timeoutMs = 250), "network")
            assertEquals("POST", server.request().method)
        }
    }

    @Test fun disconnectedServerFallsBack() {
        // A bound socket without an HTTP listener is not in use by another service.
        java.net.ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { socket ->
            val url = URL("http", "127.0.0.1", socket.localPort, "/stt")
            socket.close()
            expectFallback(CloudTranscriptionClient(timeoutMs = 500, open = {
                url.openConnection(Proxy.NO_PROXY) as HttpURLConnection
            }), "network")
        }
    }

    @Test fun invalidOrLocalConfigurationAndOversizedAudioAreNeverUploaded() {
        val opened = AtomicInteger()
        val client = CloudTranscriptionClient(open = { opened.incrementAndGet(); error("Unexpected upload") })
        val target = requireNotNull(settings.target())
        val local = LocalSpeech()
        for (incomplete in listOf(
            TranscriptionSettings(), settings.copy(cloud = false), settings.copy(key = ""),
            settings.copy(provider = "unknown"), settings.copy(provider = "dashscope", workspace = ""),
            settings.copy(provider = "dashscope", workspace = "ws.example.com/invalid"),
            settings.copy(base = ""), settings.copy(base = "https://synthetic.example/#fragment"), settings.copy(model = ""),
        )) {
            val engine = CloudSpeechEngine(local, incomplete::target, client) { error(it) }
            assertEquals("local", engine.transcribe(pcm))
        }
        for ((limit, samples) in listOf(target.copy(maxSeconds = 1) to FloatArray(16001),
            target.copy(maxBytes = wav.size - 1) to pcm,
        )) {
            val engine = CloudSpeechEngine(local, { limit }, client) { error(it) }
            assertEquals("local", engine.transcribe(samples))
        }
        assertEquals(0, opened.get())
        assertEquals(11, local.called)
    }

    @Test fun audioThatMayNotLeaveThePhoneNeverReachesTheService() {
        val client = CloudTranscriptionClient(open = { error("Unexpected upload") })
        val local = LocalSpeech()
        val quality = LocalQualityEngine(local, selected = { false }, open = { error("Unexpected precise model") })
        val engine = CloudSpeechEngine(quality, settings::target, client) { error(it) }
        assertEquals("local", engine.recognizeOnDevice(pcm).text)
        assertEquals(1, local.called)
    }

    @Test fun validEmptyCloudResultAndSilentConnectionTestDoNotCallLocal() {
        Server("""{"text":" <|silence|> "}""").use { server ->
            val local = LocalSpeech()
            val client = server.client()
            val target = requireNotNull(settings.target())
            val engine = CloudSpeechEngine(local, { target }, client) { error(it) }
            assertEquals("", engine.transcribe(pcm))
            assertEquals(0, local.called)
            server.request()
        }
        Server("""{"text":""}""").use { server ->
            assertEquals(CloudTranscriptionResult.Text(""), server.client().test(requireNotNull(settings.target())))
            val silence = multipartParts(server.request()).getValue("file").second.toByteArray(Charsets.ISO_8859_1)
            assertEquals(44 + 16000 * 2, silence.size)
            assertTrue(silence.drop(44).all { it == 0.toByte() })
        }
    }

    private fun expectFallback(client: CloudTranscriptionClient, kind: String) {
        val local = LocalSpeech()
        val logs = mutableListOf<String>()
        val engine = CloudSpeechEngine(local, settings::target, client, logs::add)
        assertEquals("local", engine.transcribe(pcm))
        assertEquals(1, local.called)
        assertSame(pcm, local.samples)
        assertEquals(listOf("$kind count=1"), logs)
        assertFalse(logs.toString().contains(key))
    }

    private class LocalSpeech : SpeechEngine {
        var called = 0
        var samples: FloatArray? = null
        override fun segments(pcm: FloatArray) = emptyList<VoiceSegment>()
        override fun transcribe(samples: FloatArray): String {
            called++
            this.samples = samples
            return "local"
        }
    }

    private data class Request(val method: String, val path: String, val authorization: String?,
        val contentType: String, val body: ByteArray)

    private class Server(body: String, status: Int = 200, drip: Boolean = false) : AutoCloseable {
        private val requests = LinkedBlockingQueue<Request>()
        private val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        private val worker = thread(isDaemon = true) {
            try {
                server.accept().use { socket ->
                    socket.soTimeout = 3000
                    val input = socket.getInputStream().buffered()
                    val startLine = input.line().split(' ')
                    val headers = generateSequence { input.line().ifEmpty { null } }.associate { line ->
                        line.substringBefore(':').lowercase() to line.substringAfter(':').trim()
                    }
                    val requestBody = ByteArray(headers.getValue("content-length").toInt())
                    java.io.DataInputStream(input).readFully(requestBody)
                    requests.add(Request(startLine[0], startLine[1], headers["authorization"],
                        headers["content-type"].orEmpty(), requestBody))
                    val bytes = body.toByteArray()
                    val output = socket.getOutputStream()
                    output.write(("HTTP/1.1 $status Fixture\r\nContent-Length: ${bytes.size}\r\n" +
                        "Connection: close\r\n\r\n").toByteArray())
                    if (drip) {
                        for (byte in bytes) {
                            Thread.sleep(55)
                            output.write(byte.toInt())
                            output.flush()
                        }
                    } else output.write(bytes)
                }
            } catch (_: IOException) {
                // Closing the test server or timing out can end the connection while it is writing.
            } catch (_: InterruptedException) {
                // The test has already observed a timeout and is shutting down the drip response.
            }
        }

        private fun InputStream.line(): String = buildString {
            while (true) {
                val byte = read()
                if (byte < 0) throw java.io.EOFException()
                if (byte == 10) break
                if (byte != 13) append(byte.toChar())
            }
        }
        fun client(timeoutMs: Int = 3000, onOpen: (URL) -> Unit = {}): CloudTranscriptionClient =
            CloudTranscriptionClient(timeoutMs, open = { url ->
                onOpen(url)
                URL("http", "127.0.0.1", server.localPort, url.file).openConnection(Proxy.NO_PROXY) as HttpURLConnection
            })
        fun request(): Request = requireNotNull(requests.poll(4, TimeUnit.SECONDS)) { "No HTTP request received" }
        override fun close() {
            server.close()
            worker.interrupt()
            worker.join(4000)
        }
    }

    private fun jsonValue(value: Any): Any = when (value) {
        is JSONObject -> value.keys().asSequence().associateWith { jsonValue(value.get(it)) }
        is JSONArray -> List(value.length()) { jsonValue(value.get(it)) }
        else -> value
    }

    private fun multipartParts(request: Request): Map<String, Pair<String, String>> {
        val separator = "--" + request.contentType.substringAfter("boundary=")
        val parts = request.body.toString(Charsets.ISO_8859_1).split(separator)
        assertEquals("", parts.first())
        assertEquals("--\r\n", parts.last())
        return parts.drop(1).dropLast(1).associate { part ->
            val headers = part.removePrefix("\r\n").substringBefore("\r\n\r\n")
            val name = Regex("""name="([^"]+)"""").find(headers)!!.groupValues[1]
            name to (headers to part.substringAfter("\r\n\r\n").removeSuffix("\r\n"))
        }
    }
}
