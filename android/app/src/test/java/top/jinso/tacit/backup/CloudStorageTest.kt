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
        val audioHeads = AtomicInteger()
        val indexWrites = AtomicInteger()
        val b2Rechecks = AtomicInteger()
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
                    val (method, url) = line().split(' ')
                    val path = url.substringBefore('?')
                    requests.incrementAndGet()
                    val headers = generateSequence { line().ifEmpty { null } }
                        .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                    val bytes = ByteArray(headers["content-length"]?.toInt() ?: 0).also { input.readFully(it) }
                    val auth = headers["authorization"].orEmpty()
                    val basic = "Basic " + Base64.getEncoder().encodeToString(("fixture-user:" + accounts.first().password).toByteArray())
                    val valid = when {
                        path.startsWith("/sample-library/") || path.startsWith("/b2-sample/") -> auth.startsWith("AWS4-HMAC-SHA256 Credential=fixture-user/") &&
                            "x-amz-date" in headers
                        path.startsWith("/dav/files/") || path.startsWith("/webdav/fictional/") -> auth == basic
                        else -> false
                    }
                    if (method == "HEAD" && path.startsWith("/b2-sample/") && path.endsWith("-index"))
                        b2Rechecks.incrementAndGet()
                    val old = data[path]
                    val tag = old?.let { "\"" + sha256(it).hexText() + "\"" }
                    fun respond(status: Int, body: ByteArray = byteArrayOf()) {
                        val response = buildString {
                            append("HTTP/1.1 $status fixture\r\nConnection: close\r\n")
                            append("Content-Length: " + body.size + "\r\n")
                            if (status == 302) append("Location: /dav/files/untrusted\r\n")
                            if (tag != null) append("x-amz-version-id: 4_zExample-01\r\n")
                            if (tag != null) append("ETag: $tag\r\n")
                            append("\r\n")
                        }
                        socket.getOutputStream().write(response.toByteArray() + body)
                    }
                    when {
                        !valid -> respond(403)
                        path.endsWith("/redirect") -> respond(302)
                        path.endsWith("/full") -> respond(507)
                        path.startsWith("/b2-sample/") && method == "PUT" &&
                            ("if-none-match" in headers || "if-match" in headers) -> respond(501)
                        method == "PUT" -> {
                            if ((!path.startsWith("/b2-sample/") && headers["if-match"] != tag) ||
                                (headers["if-none-match"] == "*" && old != null)) respond(412)
                            else {
                                if (path.endsWith("-index")) indexWrites.incrementAndGet()
                                data[path] = bytes
                                respond(if (old == null) 201 else 204)
                            }
                        }
                        old == null -> respond(404)
                        method == "DELETE" -> {
                            if (if (path.startsWith("/b2-sample/")) url != "$path?versionId=4_zExample-01" || "if-match" in headers
                                else headers["if-match"] != tag)
                                respond(412)
                            else { data.remove(path); respond(204) }
                        }
                        method == "HEAD" -> {
                            if ("-pcm-" in path) audioHeads.incrementAndGet()
                            respond(200)
                        }
                        else -> respond(200, old)
                    }
                }
            }
        }
        try {
            val b2 = BackupPreset.B2.account("", "us-west-004", "b2-sample", "fixture-user", "test")
            val pan = BackupPreset.PAN123.account("fictional", "", "", "fixture-user", accounts.first().password)
            for (account in accounts + b2 + pan) {
                val remote = HttpPhoneStorage(account) { url ->
                    if (account === pan) {
                        assertEquals("https", url.protocol)
                        assertEquals("webdav.123pan.cn", url.host)
                        assertTrue(url.path.startsWith("/webdav/fictional/"))
                    }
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
                if (account === b2) {
                    // Reducing the history is also an index publication, but it
                    // must never acquire a new restore point's rollback receipt.
                    PhoneBackup(remote, key).use { client ->
                        val plan = client.preview(1, epoch, 60)
                        val previous = b2Rechecks.get()
                        val before = indexWrites.get()
                        val failure = assertThrows(CloudFailure::class.java) {
                            client.cleanup(plan, epoch, 60) {
                                cloudCheck(b2Rechecks.get() == previous, CloudIssue.CHANGED)
                            }
                        }
                        assertEquals(CloudIssue.CHANGED, failure.issue)
                        assertEquals(previous + 1, b2Rechecks.get())
                        assertEquals(before, indexWrites.get())
                        assertEquals(2, client.points().size)
                    }
                    // The first conditional write is rejected. A deletion during the following
                    // HEAD must suppress the second PUT, even if a later rollback would succeed.
                    for (secret in listOf(key, newPhoneBackupKey())) {
                        val previous = b2Rechecks.get()
                        val before = indexWrites.get()
                        PhoneBackup(remote, secret).use { client ->
                            val failure = assertThrows(CloudFailure::class.java) {
                                client.save(PhoneScope(false, true), epoch, { it.write(text) },
                                    { listOf(PhoneClip(70) { ByteArray(1202) }) }, {
                                        cloudCheck(b2Rechecks.get() == previous, CloudIssue.CHANGED)
                                    }, 70)
                            }
                            assertEquals(CloudIssue.CHANGED, failure.issue)
                            assertEquals(before, indexWrites.get())
                            assertEquals(previous + 1, b2Rechecks.get())
                            if (secret == key) assertEquals(2, client.points().size)
                            else assertEquals(CloudIssue.MISSING, assertThrows(CloudFailure::class.java) { client.points() }.issue)
                        }
                    }
                }
                val name = "tacit-phone-v1-" + "a".repeat(32) + "-point-" + "b".repeat(64)
                remote.put(name, text)
                val stored = checkNotNull(remote.read(name, text.size))
                assertThrows(CloudFailure::class.java) { remote.delete(name, "\"wrong\"", stored.version) }
                if (account === b2) assertThrows(CloudFailure::class.java) { remote.delete(name, stored.tag!!, null) }
                remote.delete(name, stored.tag!!, stored.version)
                assertNull(remote.read(name, text.size))
                val count = requests.get()
                assertThrows(CloudFailure::class.java) { remote.delete("../outside", stored.tag, stored.version) }
                assertThrows(CloudFailure::class.java) { remote.delete(name.substringBefore("-point-") + "-index", stored.tag, stored.version) }
                assertEquals(count, requests.get())
                assertEquals(CloudIssue.ADDRESS, assertThrows(CloudFailure::class.java) { remote.read("redirect", 10) }.issue)
                assertEquals(count + 1, requests.get())
                assertEquals(CloudIssue.ADDRESS, assertThrows(CloudFailure::class.java) { remote.put("redirect", text) }.issue)
                assertEquals(count + 2, requests.get())
                assertEquals(CloudIssue.FULL, assertThrows(CloudFailure::class.java) { remote.put("full", text) }.issue)
                if (account === b2) assertEquals(CloudIssue.UNSUPPORTED, assertThrows(CloudFailure::class.java) {
                    remote.put("other", text, create = true)
                }.issue)
                remote.put("example-index", text, create = true)
                assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { remote.put("example-index", text, create = true) }.issue)
                assertEquals(CloudIssue.INVALID, assertThrows(CloudFailure::class.java) { remote.read("example-index", text.size - 1) }.issue)
            }
            assertEquals(accounts.size + 2, audioHeads.get())
        } finally { server.close(); worker.join(5000) }
    }
}
