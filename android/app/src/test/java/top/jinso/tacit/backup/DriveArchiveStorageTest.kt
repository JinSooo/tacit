package top.jinso.tacit.backup

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.time.ZoneOffset
import java.util.concurrent.CancellationException
import java.util.zip.ZipInputStream
import kotlin.random.Random
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.sync.DeviceStatus
import top.jinso.tacit.sync.base64url
import top.jinso.tacit.sync.decode64
import top.jinso.tacit.sync.integer

class DriveArchiveStorageTest {
    @get:Rule val cache = TemporaryFolder()
    private val spec = JSONObject(File("../../schema/fixtures/drive-archive.json").readText())
    private val slot = spec.getString("slot")
    private val chunk = spec.getInt("chunkBytes")
    private val session = "b".repeat(64)
    private val name = spec.getJSONObject("names").getString("pcm")
    private val upload = "98654321-abcd-4ef0-8a90-3456789abcde"

    private inner class Folder {
        val files = mutableMapOf<String, ByteArray>()
        var onRead: (JSONObject) -> Unit = {}
        private var begin = JSONObject()
        private val buffer = ByteArrayOutputStream()
        var aborts = 0
        var enabled = true
        var loseResponse = false
        val commits = mutableListOf<String>()
        val client = DriveTransfer(slot) { op, job ->
            assertEquals("backup.transfer", op)
            val action = job.getString("action")
            if (action == "status") {
                JSONObject().put("slot", slot).put("file", spec.getString("file")).put("available", true)
                    .put("archive", enabled).put("archive_session", session)
            } else {
                assertEquals(slot, job.getString("slot"))
                assertEquals(session, job.getString("session"))
                if (!enabled) throw DeviceStatus(403, op)
                when (action) {
                    "archive-read" -> {
                        val data = files[job.getString("name")]
                        val result = JSONObject().put("found", data != null)
                        if (data != null) {
                            result.put("bytes", data.size).put("tag", sha256(data).hexText())
                            if (!job.getBoolean("head")) {
                                val offset = job.getInt("offset")
                                result.put("offset", offset).put("data", data.copyOfRange(offset, minOf(offset + chunk, data.size)).base64url())
                            }
                        }
                        result.also(onRead)
                    }
                    "archive-begin" -> {
                        begin = job
                        buffer.reset()
                        JSONObject().put("upload", upload).put("chunk_bytes", chunk)
                    }
                    "archive-chunk" -> {
                        assertEquals(upload, job.getString("upload"))
                        assertEquals(buffer.size().toLong(), job.integer("offset"))
                        buffer.write(job.getString("data").decode64())
                        JSONObject().put("next", buffer.size())
                    }
                    "archive-abort" -> {
                        aborts++
                        JSONObject().put("ok", true)
                    }
                    "archive-finish" -> {
                        val data = buffer.toByteArray()
                        val tag = sha256(data).hexText()
                        val file = begin.getString("name")
                        for (row in listOf(begin, job)) {
                            assertEquals(data.size.toLong(), row.integer("bytes"))
                            assertEquals(tag, row.getString("sha256"))
                        }
                        val old = files[file]
                        if (old == null) assertTrue(begin.getBoolean("create"))
                        else if (begin.opt("prior") != sha256(old).hexText()) throw DeviceStatus(409, op)
                        commits.add(file)
                        files[file] = data
                        if (loseResponse) throw IOException("lost")
                        JSONObject().put("tag", tag).put("bytes", data.size)
                    }
                    else -> error("unexpected action")
                }
            }
        }
        fun open() = client.archiveStorage(session) {}
    }

    @Test fun returningAfterAnOfflineReactivationCannotAcquireNewConsentFromStatus() {
        val folder = Folder()
        for (previous in listOf(null, "a".repeat(64), session.uppercase())) {
            val failure = assertThrows(CloudFailure::class.java) { folder.client.archiveStorage(previous) {} }
            assertEquals(CloudIssue.ACCESS, failure.issue)
        }
        assertTrue(folder.commits.isEmpty())
        assertNotNull(folder.open())
    }

    @Test fun verifiedIncrementalAudioSurvivesTheNextDailySelectionAndTheOriginalPhone() {
        val folder = Folder()
        val key = newPhoneBackupKey()
        val first = Random(43).nextBytes(576000)
        val second = Random(89).nextBytes(32000)
        val time = 1796000000000L
        val start = PhoneClip(time) { first.copyOf() }
        val end = PhoneClip(time + 86400000L) { second.copyOf() }
        val ids = PhoneBackup(folder.open(), key).use {
            val one = it.save(PhoneScope.All, "fixture.one", { out -> out.write(7) }, { listOf(start, end) }, {}, time)
            val two = it.save(PhoneScope.All, "fixture.one", { out -> out.write(8) }, { listOf(end) }, {}, time + 1)
            listOf(two.id, one.id)
        }
        assertEquals(2, folder.commits.count { "-pcm-" in it })
        assertTrue(folder.files.values.none { it.contentEquals(first) })
        PhoneBackup(folder.open(), key).use { copy ->
            val points = copy.points()
            assertEquals(ids, points.map { it.id })
            val day = copy.recordingDays(points.last(), { "replacement.local" }, ZoneOffset.UTC).minBy { it.date }
            val out = ByteArrayOutputStream()
            copy.exportAudio(cache.root, points.last(), { "replacement.local" }, day) { out }
            ZipInputStream(out.toByteArray().inputStream()).use {
                assertNotNull(it.nextEntry)
                assertArrayEquals(first, it.readBytes().drop(44).toByteArray())
                assertNull(it.nextEntry)
            }
        }
        assertThrows(CloudFailure::class.java) { PhoneBackup(folder.open(), newPhoneBackupKey()).use { it.points() } }
    }

    @Test fun cancellationBeforeIndexCommitAndUnknownCommitDoNotRollBackGoodData() {
        val folder = Folder()
        val client = folder.open()
        val catalog = spec.getJSONObject("names").getString("catalog")
        val initial = Random(9).nextBytes(85)
        val next = Random(11).nextBytes(86)
        client.put(catalog, initial, create = true)
        val tag = client.read(catalog, 0, head = true)!!.tag!!
        assertThrows(CancellationException::class.java) {
            client.put(catalog, next, tag) { throw CancellationException() }
        }
        assertEquals(1, folder.aborts)
        assertArrayEquals(initial, client.read(catalog, 100)!!.bytes)
        folder.loseResponse = true
        assertThrows(CloudFailure::class.java) { client.put(catalog, next, tag) }
        assertEquals(2, folder.aborts)
        assertArrayEquals(next, folder.open().read(catalog, 100)!!.bytes)
        folder.loseResponse = false
        assertThrows(CloudFailure::class.java) { client.put(catalog, initial, tag) }
        assertArrayEquals(next, folder.files[catalog])
        assertEquals(2, folder.commits.size)
    }

    @Test fun missingGrantMalformedObjectAndSplitReadAreRejected() {
        val folder = Folder()
        folder.enabled = false
        assertEquals(CloudIssue.ACCESS, assertThrows(CloudFailure::class.java) { folder.open() }.issue)
        folder.enabled = true
        val remote = folder.open()
        val deny = spec.getJSONArray("deny")
        repeat(deny.length()) { assertThrows(CloudFailure::class.java) { remote.read(deny.getString(it), 100) } }
        assertThrows(CloudFailure::class.java) { remote.read(spec.getJSONObject("names").getString("computer"), 100) }
        val audio = Random(90).nextBytes(chunk + 47)
        remote.put(name, audio)
        assertArrayEquals(audio, remote.read(name, audio.size)!!.bytes)
        folder.onRead = { if (it.optInt("offset") == chunk) it.put("tag", "0".repeat(64)) }
        assertThrows(CloudFailure::class.java) { remote.read(name, audio.size) }
        folder.onRead = { it.put("tag", "c".repeat(64)) }
        assertThrows(CloudFailure::class.java) { remote.read(name, audio.size) }
        folder.enabled = false
        assertEquals(CloudIssue.ACCESS, assertThrows(CloudFailure::class.java) { remote.read(name, audio.size) }.issue)
    }

    @Test fun aPickedArchiveNeverTrustsProviderSizesOrReturnsShortHeaders() {
        val raw = Random(88).nextBytes(131075)
        assertArrayEquals(raw, readArchiveObject(raw.inputStream(), raw.size) {})
        assertThrows(CloudFailure::class.java) { readArchiveObject(raw.inputStream(), raw.size - 1) {} }
        assertThrows(CloudFailure::class.java) { readArchiveObject(raw.inputStream(0, 27), raw.size) {} }
        var active = true
        assertThrows(CancellationException::class.java) {
            readArchiveObject(raw.inputStream(), raw.size) {
                if (!active) throw CancellationException()
                active = false
            }
        }
    }
}
