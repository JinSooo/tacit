package top.jinso.tacit.backup

import java.io.DataInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.SocketException
import kotlin.concurrent.thread
import java.net.URL
import java.time.Instant
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class CloudStorageTest {
    @get:Rule val tmp = TemporaryFolder()
    private val accounts = JSONArray(File("../../schema/fixtures/cloud-backup.json").readText()).let { data ->
        (0 until data.length()).map { i ->
            val row = data.getJSONObject(i)
            CloudAccount(Provider.valueOf(row.getString("provider").uppercase()), row.getString("endpoint"),
                "fixture-user", "fixture" + "-value", row.getString("bucket"), row.getString("region"))
        }
    }

    @Test fun pathStyleSignatureMatchesIndependentBotocoreFixture() {
        val s3 = accounts.single { it.provider == Provider.S3 }
        val headers = s3Headers(s3, s3.base().resolve("fixture"), "PUT", "paper".toByteArray(), Instant.parse("2026-12-20T08:42:00Z"))
        // S3SigV4Auth with the request date frozen, no session credentials.
        assertEquals("d5fe2cd62cc5d6eef752d19e5c22d2997697275599471c02ffc2f780ae0f68bb",
            headers.getValue("Authorization").substringAfter("Signature="))
    }

    @Test fun rejectAmbiguousOrInsecureDestinationsBeforeSendingAnything() {
        for (endpoint in listOf("http://test.example/", "https://test.example/?user", "https://test.example/#f",
            "https://user@test.example/", "https://test.example/a/../b/", "https://test.example:0/")) {
            for (account in accounts) assertEquals(CloudIssue.ADDRESS, assertThrows(CloudFailure::class.java) {
                CloudAccount(account.provider, endpoint, "user", "test", account.bucket, account.region).base()
            }.issue)
        }
        assertThrows(CloudFailure::class.java) { CloudAccount(Provider.S3, "https://s3.example", "user", "test", "../x", "auto").base() }
    }

    @Test fun bothProvidersRoundTripWithConditionalWritesAndRejectRedirectsAndOversizedDownloads() {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val requests = AtomicInteger()
        val heads = AtomicInteger()
        val data = ConcurrentHashMap<String, ByteArray>()
        val worker = thread(isDaemon = true) {
            while (!server.isClosed) {
                val socket = try { server.accept() } catch (e: SocketException) {
                    if (server.isClosed) break else throw e
                }
                socket.use {
                    socket.soTimeout = 5000
                    val input = DataInputStream(socket.getInputStream().buffered())
                    // Only the fixture's ASCII HTTP request line and header names use readLine.
                    @Suppress("DEPRECATION")
                    fun line() = checkNotNull(input.readLine())
                    val (method, path) = line().split(' ')
                    requests.incrementAndGet()
                    val headers = generateSequence { line().ifEmpty { null } }
                        .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                    val bytes = ByteArray(headers["content-length"]?.toInt() ?: 0).also { input.readFully(it) }
                    val auth = headers["authorization"].orEmpty()
                    val basic = "Basic " + Base64.getEncoder().encodeToString(("fixture-user:" + accounts.first().password).toByteArray())
                    val valid = when {
                        path.startsWith("/sample-library/") -> auth.startsWith("AWS4-HMAC-SHA256 Credential=fixture-user/") &&
                            "x-amz-date" in headers
                        path.startsWith("/dav/files/") -> auth == basic
                        else -> false
                    }
                    val old = data[path]
                    val tag = old?.let { "\"" + sha256(it).hexText() + "\"" }
                    fun respond(status: Int, body: ByteArray = byteArrayOf()) {
                        val response = buildString {
                            append("HTTP/1.1 $status fixture\r\nConnection: close\r\n")
                            append("Content-Length: " + body.size + "\r\n")
                            if (status == 302) append("Location: /dav/files/untrusted\r\n")
                            if (tag != null) append("ETag: $tag\r\n")
                            append("\r\n")
                        }
                        socket.getOutputStream().write(response.toByteArray() + body)
                    }
                    when {
                        !valid -> respond(403)
                        path.endsWith("/redirect") -> respond(302)
                        path.endsWith("/full") -> respond(507)
                        method == "PUT" -> {
                            if (headers["if-match"] != tag || (headers["if-none-match"] == "*" && old != null)) respond(412)
                            else {
                                data[path] = bytes
                                respond(if (old == null) 201 else 204)
                            }
                        }
                        old == null -> respond(404)
                        method == "HEAD" -> { heads.incrementAndGet(); respond(200) }
                        else -> respond(200, old)
                    }
                }
            }
        }
        try {
            for (account in accounts) {
                val remote = HttpPhoneStorage(account) { url ->
                    URL("http://127.0.0.1:" + server.localPort + url.file).openConnection(Proxy.NO_PROXY) as HttpURLConnection
                }
                val key = newPhoneBackupKey()
                val text = "Fictional flock of birds".toByteArray()
                val epoch = "test.zero"
                val first = PhoneBackup(remote, key).use { client ->
                    fun save(date: Long) = client.save(PhoneScope(false, true), epoch, { it.write(text) },
                        { listOf(PhoneClip(date) { ByteArray(1200) }) }, {}, date)
                    save(50L).also { save(60L) }
                }
                PhoneBackup(remote, key).use { client ->
                    assertEquals(first, client.points().last())
                    assertArrayEquals(text, client.restoreText(tmp.root, first, { "clean.zero" }) { it.readBytes() })
                }
                val count = requests.get()
                assertEquals(CloudIssue.ADDRESS, assertThrows(CloudFailure::class.java) { remote.read("redirect", 10) }.issue)
                assertEquals(count + 1, requests.get())
                assertEquals(CloudIssue.FULL, assertThrows(CloudFailure::class.java) { remote.put("full", text) }.issue)
                remote.put("example", text, create = true)
                assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { remote.put("example", text, create = true) }.issue)
                assertEquals(CloudIssue.INVALID, assertThrows(CloudFailure::class.java) { remote.read("example", text.size - 1) }.issue)
            }
            assertEquals(2, heads.get())
        } finally { server.close(); worker.join(5000) }
    }
}
