package top.jinso.tacit.backup

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.zip.ZipInputStream
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.audio.AudioContinuation
import top.jinso.tacit.audio.AudioLedger
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.audioPublication
import top.jinso.tacit.audio.jvmAudioStore
import top.jinso.tacit.data.PhoneExportRow
import top.jinso.tacit.data.writePhoneArchive

class PhoneBackupLinesTest {
    @get:Rule val temp = TemporaryFolder()
    private val device = "android-fixture"
    private val root = "01KA0000000000000000000001"
    private val epoch = "fixture.one"
    private val start = Instant.parse("2026-12-11T04:05:06Z").toEpochMilli()
    private val key = newPhoneBackupKey()
    private val first = ShortArray(SAMPLE_RATE) { (it * 31).toShort() }
    private val tail = ShortArray(SAMPLE_RATE) { (it * 17 + 9).toShort() }
    private val a = "11111111-1111-4111-8111-111111111111"
    private val b = "22222222-2222-4222-8222-222222222222"

    private class Store : PhoneStorage {
        val objects = mutableMapOf<String, ByteArray>()
        val reads = mutableListOf<String>()
        var received = 0L
        var onRead: (String) -> Unit = {}
        var version: String? = null
        val index get() = objects.keys.single { it.endsWith("-index") }
        val pcm get() = reads.filter { "-pcm-" in it }
        override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
            reads += name
            onRead(name)
            val bytes = objects[name] ?: return null
            if (!head) check(bytes.size <= limit)
            if (!head) received += bytes.size
            return RemoteBytes(if (head) byteArrayOf() else bytes.copyOf(), sha256(bytes).hexText(),
                bytes.size.toLong(), version)
        }
        override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
            if (create) check(name !in objects)
            if (priorTag != null) check(priorTag == sha256(objects.getValue(name)).hexText())
            objects[name] = bytes.copyOf()
        }
        override fun delete(name: String, tag: String, version: String?) {
            check(tag == sha256(objects.getValue(name)).hexText())
            objects.remove(name)
        }
    }

    private fun ShortArray.pcm(from: Int, end: Int): ByteArray =
        ByteBuffer.allocate((end - from) * 2).order(ByteOrder.LITTLE_ENDIAN)
            .apply { asShortBuffer().put(this@pcm, from, end - from) }.array()

    // The same wall second contains two lines and a punctuation row. Another block starts
    // at exactly the same time and separates the owner from its real continuation.
    private inner class Fixture(second: ShortArray = tail, main: ShortArray = first) {
        val disk = jvmAudioStore(temp.newFolder(), { SecretKeySpec(ByteArray(32) { 15 }, "AES") })
        val remote = Store()
        val record: JSONObject
        var staged = mutableListOf<SealedPhoneLines>()
        lateinit var point: PhonePoint
        var pin: String? = null
        var authorized = true
        val access get() = PhoneLineAccess(record, epoch, checkNotNull(pin), staged.single())
        val lines get() = PhoneBackup(null, key).use { it.localLines(access) }
        init {
            disk.addConversation(JSONObject().put("id", "scene").put("labels", JSONObject().put("voice", 1)))
            disk.add(main, start, captureRun = "run", id = a)
            disk.add(ShortArray(main.size) { 99 }, start, captureRun = "unrelated")
            disk.add(second, start + main.size * 1000L / SAMPLE_RATE, captureRun = "run", id = b)
            fun row(from: Int, count: Int, words: String) = JSONObject().put("start", from)
                .put("length", count).put("speaker", "voice").put("text", words)
            val rows = listOf(row(733, 875, "绿风筝。"), row(1620, 12, "。"),
                row(5731, main.size - 5731, "再拿一卷线。").put("nextAudio", AudioContinuation(b, 2467).json()))
            val clip = disk.clip(a)!!.put("analyzed", true).put("conversation", "scene")
                .put("utterances", JSONArray(rows))
            disk.save(disk.clip(b)!!.put("analyzed", true).put("conversation", "scene")
                .put("previousAudio", AudioContinuation(a, 2467).json()).put("utterances", JSONArray()))
            val publication = checkNotNull(audioPublication(clip, rows, ZoneOffset.UTC) { "我" })
            AudioLedger(disk).persistTranscript(clip, root)
            rows.forEach { it.put("done", true).put("record", root).remove("text") }
            disk.save(clip)
            record = JSONObject().put("schema", 1).put("id", root).put("device", device)
                .put("source", "android.audio").put("source_ref", sha256("$device:android.audio:audio:$a".toByteArray()).hexText())
                .put("kind", "span").put("title", "纸风筝").put("body", publication.body)
                .put("t_start", Instant.ofEpochMilli(publication.start).toString())
                .put("t_end", Instant.ofEpochMilli(publication.end).toString())
                .put("capture", JSONObject().put("method", "asr")).put("sensitivity", "normal").put("redactions", 0)
                .put("context", JSONObject().put("extra", JSONObject().put("conversation_scene_id", "scene")))
        }

        fun save(index: Boolean = true, now: Long = start + 10_000, scope: PhoneScope = PhoneScope.All,
                 privateTree: Boolean = false, deleted: Boolean = false, fromElsewhere: Boolean = false,
                 storage: PhoneStorage = remote, journal: PhoneIndexJournal? = null) {
            staged = mutableListOf()
            val audio = PhoneRecordings(Any(), disk, { 0 }, { clip, id -> authorized && clip == a && id == root }) {}
            PhoneBackup(storage, key, journal = journal).use { writer ->
                point = writer.save(scope, epoch, { out ->
                    writePhoneArchive({ out }, {}, device, scope.privateText, ZoneOffset.UTC, Instant.EPOCH, {
                        sequenceOf(PhoneExportRow(JSONObject(record.toString()), fromElsewhere, deleted, privateTree))
                    }, cloudSnapshot = true, onArchivedAudio = { audio.observe(it) })
                }, { audio.clips }, audio::verify, now,
                    stageLines = if (index) { rows -> staged.addAll(rows) } else null,
                    commit = if (journal == null) null else { _, _ -> /* interrupted before local commit */ })
                pin = writer.lineCatalog?.digest
            }
            remote.reads.clear()
            remote.received = 0
        }

        fun read(line: PhoneLine, credentials: () -> PhoneLineAccess = { access }): ByteArray {
            var retained: ByteArray? = null
            lateinit var result: ByteArray
            PhoneBackup(remote, key).use { reader ->
                reader.readLine(line, { it(credentials()) }) { pcm ->
                    retained = pcm
                    result = pcm.copyOf()
                }
            }
            assertTrue(checkNotNull(retained).all { it == 0.toByte() })
            return result
        }
        fun reject(line: PhoneLine, credentials: () -> PhoneLineAccess = { access }): CloudIssue =
            assertThrows(CloudFailure::class.java) {
                PhoneBackup(remote, key).use { reader ->
                    reader.readLine(line, { it(credentials()) }) { fail("Unauthorized playback") }
                }
            }.issue
    }

    @Test fun realArchiveAndEncryptedAudioStillFindTheExactSamplesAfterLocalExpiry() {
        with(Fixture()) {
            save()
            assertEquals(setOf(0, 1), lines.keys)
            val single = lines.getValue(0)
            val pair = lines.getValue(1)
            assertEquals(2, pair.audio.utterance)
            assertEquals(5731, pair.audio.startSample)
            assertTrue(remote.reads.isEmpty())
            disk.prune(1, start + 3 * 86_400_000L)
            assertTrue(disk.clips().isEmpty())
            assertEquals(root, disk.transcripts().single().getString("recordId"))
            assertEquals(3, point.clips)
            assertEquals(6, remote.objects.size) // Existing index, point, text and three PCM objects, no sidecars.
            assertTrue(staged.single().data.size < MAX_LINE_RECEIPT)
            assertFalse(String(staged.single().data).contains(a))
            assertFalse(remote.objects.values.any { String(it).contains("再拿一卷线") })
            for ((name, bytes) in remote.objects) {
                if ("-text-" in name || ("-pcm-" in name && !name.endsWith(single.first.id) &&
                    !name.endsWith(pair.next!!.id))) bytes[0]++
            }
            assertArrayEquals(first.pcm(733, 1608), read(single))
            assertEquals(listOf(single.first.id), remote.pcm.map { it.substringAfterLast('-') })
            remote.reads.clear()
            assertArrayEquals(first.pcm(5731, SAMPLE_RATE) + tail.pcm(0, 2467), read(pair))
            assertEquals(listOf(pair.first.id, pair.next!!.id), remote.pcm.map { it.substringAfterLast('-') })
            assertTrue(remote.reads.none { "-text-" in it })
        }
    }

    @Test fun theSameEncryptedBlockAtTwoRealOffsetsIsFetchedOnce() {
        with(Fixture(first)) {
            save()
            val pair = lines.getValue(1)
            assertEquals(pair.first.id, pair.next!!.id)
            assertNotEquals(pair.first.position, pair.next.position)
            assertArrayEquals(first.pcm(5731, SAMPLE_RATE) + first.pcm(0, 2467), read(pair))
            assertEquals(1, remote.pcm.size)
        }
    }

    @Test fun oldPointsKeepDailyExportButNeverAcquireGuessedLinePositions() {
        with(Fixture()) {
            save(index = false)
            assertNull(pin)
            assertTrue(staged.isEmpty())
            PhoneBackup(remote, key).use { reader ->
                val day = reader.recordingDays(point, { epoch }, ZoneOffset.UTC).single()
                assertEquals(3, day.clips)
                val stream = ByteArrayOutputStream()
                reader.exportAudio(temp.root, point, { epoch }, day) { stream }
                ZipInputStream(stream.toByteArray().inputStream()).use { zip ->
                    assertNotNull(zip.nextEntry)
                    assertArrayEquals(first.pcm(0, SAMPLE_RATE), zip.readBytes().drop(44).toByteArray())
                }
            }
        }
    }

    @Test fun theLocalPinSurvivesAnOfflineAttemptAndIsWithdrawnAlongWithTheRestorePoint() {
        with(Fixture()) {
            save()
            val account = CloudAccount(Provider.WEBDAV, "https://storage.example/", "fixture", "test")
            val old = PhoneProfile.from(PhoneProfile(account, key).json())
            assertNull(old.lineCatalog)
            val saved = old.updated(32, point, catalog = pin)
            val offline = PhoneProfile.from(saved.updated(0, failure = CloudIssue.OFFLINE).json())
            assertNotNull(offline.lineCatalog)
            assertEquals(pin, offline.lineCatalog)
            assertNull(PhoneProfile.from(offline.withoutRestorePoint().json()).lineCatalog)
            assertNull(offline.updated(0, point.copy(scope = PhoneScope(false, false))).lineCatalog)
        }
    }

    @Test fun duplicateLedgerEntriesCannotSilentlyChooseOneEvenAfterOneClipExpired() {
        with(Fixture()) {
            val saved = disk.transcripts().single()
            val duplicate = JSONObject(saved.toString()).put("clipId", "expired")
            for (rows in listOf(listOf(saved, duplicate), listOf(duplicate, saved), listOf(saved, saved))) {
                val index = PhoneRecordingIndex(disk.clips(), rows) { _, _ -> true }
                index.observe(record)
                assertNull(index.publication(a))
            }
        }
    }

    @Test fun staleTextSourceAndUnpublishedSamplesDoNotGetReceiptsEvenAtTheSameTime() {
        fun unsupported(change: Fixture.() -> Unit) = with(Fixture()) {
            change()
            save()
            assertTrue(staged.isEmpty())
            assertEquals(3, point.clips)
        }
        unsupported { record.put("source_ref", sha256("$device:android.audio:audio:$b".toByteArray()).hexText()) }
        unsupported { record.put("body", record.getString("body").replace("风筝", "飞船")) }
        unsupported { record.put("sensitivity", "private") }
        unsupported { record.put("redactions", 1) }
        unsupported { record.put("corrects", "older") }
        unsupported { record.getJSONObject("capture").put("method", "import") }
        unsupported { record.getJSONObject("context").getJSONObject("extra").put("conversation_scene_id", "other") }
        unsupported { authorized = false }
        unsupported { disk.save(disk.clip(a)!!.put("segmentSplit", true)) }
        unsupported {
            val clip = disk.clip(a)!!
            clip.getJSONArray("utterances").getJSONObject(0).put("start", 712)
            disk.save(clip)
        }
        with(Fixture()) {
            save(privateTree = true)
            assertTrue(staged.isEmpty())
            save(deleted = true)
            assertTrue(staged.isEmpty())
            save(fromElsewhere = true)
            assertTrue(staged.isEmpty())
            save(scope = PhoneScope(false, false))
            assertTrue(staged.isEmpty())
            assertNull(pin)
            assertEquals(0, point.clips)
        }
    }

    @Test fun unprovenTailCannotBeReplacedByTheBlockThatLooksClosest() {
        with(Fixture()) {
            disk.save(disk.clip(b)!!.put("captureRun", "another"))
            save()
            assertEquals(setOf(0), lines.keys)
        }
        with(Fixture()) {
            disk.save(disk.clip(b)!!.put("previousAudio", AudioContinuation(a, 2466).json()))
            save()
            assertEquals(setOf(0), lines.keys)
        }
        with(Fixture(main = first.copyOf(first.size - 1))) {
            save()
            assertEquals(setOf(0), lines.keys)
        }
    }

    @Test fun sealedReceiptAndLiveRecordAreRequiredBeforeEvenReadingTheCatalog() {
        with(Fixture()) {
            save()
            val line = lines.getValue(0)
            val good = access
            val proof = good.receipt
            fun changed(record: JSONObject = good.record, newEpoch: String = epoch, receipt: SealedPhoneLines = proof) {
                reject(line) { PhoneLineAccess(record, newEpoch, good.catalog, receipt) }
            }
            changed(JSONObject(record.toString()).put("body", "已改写"))
            changed(JSONObject(record.toString()).put("device", "other-device"))
            changed(JSONObject(record.toString()).put("sensitivity", "private"))
            changed(JSONObject(record.toString()).put("source_ref", "incorrect"))
            changed(newEpoch = "fixture.two")
            changed(receipt = SealedPhoneLines(proof.root, proof.point, proof.data.copyOf().also { it[18]++ }))
            changed(receipt = SealedPhoneLines("another", proof.point, proof.data))
            changed(receipt = SealedPhoneLines(root, proof.point, ByteArray(MAX_LINE_RECEIPT + 1)))
            reject(line.copy(line = 1))
            reject(line.copy(audio = line.audio.copy(startSample = 12)))
            reject(line.copy(first = line.first.copy(position = 1)))
            assertTrue(remote.reads.isEmpty())
        }
    }

    @Test fun aCorruptOrLostSelectedBlockNeverFallsBackAndTextCanStillBeRestored() {
        with(Fixture()) {
            save()
            val pair = lines.getValue(1)
            val selected = remote.objects.keys.single { it.endsWith(pair.next!!.id) }
            val missing = remote.objects.remove(selected)!!
            assertEquals(CloudIssue.MISSING, reject(pair))
            remote.objects[selected] = missing.also { it[27]++ }
            assertEquals(CloudIssue.INVALID, reject(pair))
            assertArrayEquals(first.pcm(733, 1608), read(lines.getValue(0)))
            PhoneBackup(remote, key).use { backup ->
                val text = backup.restoreText(temp.root, point, { epoch }) {
                    ZipInputStream(it).use { zip ->
                        while (checkNotNull(zip.nextEntry).name != "records.jsonl") zip.closeEntry()
                        JSONObject(String(zip.readBytes())).getJSONObject("record").getString("body")
                    }
                }
                assertEquals(record.getString("body"), text)
            }
            remote.objects.getValue(remote.objects.keys.single { "-point-" in it })[0]++
            remote.reads.clear()
            assertEquals(CloudIssue.INVALID, reject(pair))
            assertTrue(remote.pcm.isEmpty())
        }
    }

    @Test fun replayOfAValidOlderIndexIsDeniedEvenIfPointAndEpochStillMatch() {
        with(Fixture()) {
            save()
            val prior = remote.objects.getValue(remote.index)
            val initial = point
            val old = lines.getValue(0)
            save()
            assertEquals(initial, point)
            assertNotEquals(old.catalog, pin)
            val current = lines.getValue(0)
            remote.objects[remote.index] = prior
            assertEquals(CloudIssue.CHANGED, reject(current))
            assertEquals(CloudIssue.CHANGED, reject(old))
            assertTrue(remote.pcm.isEmpty())
        }
    }

    @Test fun aLateVersionChangeAfterGettingThePcmStillCancelsPlayback() {
        with(Fixture()) {
            save()
            val line = lines.getValue(0)
            remote.onRead = { name -> if ("-pcm-" in name) remote.version = "replacement" }
            assertEquals(CloudIssue.CHANGED, reject(line))
            assertEquals(1, remote.pcm.size)
        }
    }

    @Test fun expiredLocalAudioKeepsItsOwnExactPointAcrossNewBackupsUntilThatPointIsRemoved() {
        with(Fixture()) {
            save()
            val saved = staged.single()
            val original = point
            val stale = lines.getValue(0)
            disk.prune(1, start + 3 * 86_400_000L)
            save(now = start + 4 * 86_400_000L)
            assertTrue(staged.isEmpty())
            assertEquals(0, point.clips)
            fun current() = PhoneLineAccess(record, epoch, checkNotNull(pin), saved)
            val candidate = PhoneBackup(null, key).use { it.localLines(current()).getValue(0) }
            assertEquals(original, candidate.point)
            assertEquals(CloudIssue.CHANGED, reject(stale, ::current))
            assertArrayEquals(first.pcm(733, 1608), read(candidate, ::current))
            PhoneBackup(remote, key).use { backup ->
                val preview = backup.preview(1, epoch, point.time)
                backup.cleanup(preview, epoch, point.time) {}
                val updated = checkNotNull(backup.lineCatalog)
                assertEquals(listOf(point.id), updated.points)
                pin = updated.digest
            }
            remote.reads.clear()
            val removed = PhoneBackup(null, key).use { it.localLines(current()).getValue(0) }
            assertEquals(CloudIssue.CHANGED, reject(removed, ::current))
            assertTrue(remote.pcm.isEmpty())
        }
    }

    @Test fun interveningDeletionOrRevisionBeforeTheContinuationIsReadCutsOffTheRequest() {
        for (delete in listOf(false, true)) with(Fixture()) {
            save()
            val pair = lines.getValue(1)
            var current = epoch
            remote.onRead = { name ->
                if (name.endsWith(pair.first.id)) {
                    if (delete) current = "fixture.deleted"
                    else record.put("body", "新版。")
                }
            }
            assertEquals(CloudIssue.CHANGED, reject(pair) {
                PhoneLineAccess(record, current, checkNotNull(pin), staged.single())
            })
            assertEquals(1, remote.pcm.size)
        }
    }

    @Test fun anInterruptedPublicationCannotBeUsedEvenWithTheProvisionalKeyAndCatalog() {
        val journal = object : PhoneIndexJournal {
            val rows = mutableMapOf<String, ByteArray>()
            override fun idsStartingWith(prefix: String) = rows.keys.filter { it.startsWith(prefix) }
            override fun read(id: String) = rows[id]
            override fun remember(id: String, receipt: ByteArray) { rows[id] = receipt.copyOf() }
            override fun forget(id: String) { rows.remove(id) }
        }
        with(Fixture()) {
            save(journal = journal)
            assertTrue(journal.rows.isNotEmpty())
            PhoneBackup(remote, key, journal = journal).use { reader ->
                assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) {
                    reader.readLine(lines.getValue(0), { it(access) }) { fail("Uncommitted recording") }
                }.issue)
            }
            assertTrue(remote.pcm.isEmpty())
        }
    }

    @Test fun sameDayThirtyTwoThirtySecondClipsCostOneOrTwoPcmObjectsOnly() {
        val main = ShortArray(30 * SAMPLE_RATE) { (it * 13).toShort() }
        val next = ShortArray(main.size) { (it * 15).toShort() }
        with(Fixture(next, main)) {
            repeat(29) { n ->
                disk.add(ShortArray(main.size) { (it + 200 + n).toShort() }, start + (n + 2) * 30_000L, captureRun = "day")
            }
            save()
            assertEquals(32, point.clips)
            val bytes = remote.objects.values.sumOf { it.size.toLong() }
            assertArrayEquals(main.pcm(733, 1608), read(lines.getValue(0)))
            val single = remote.received
            assertEquals(1, remote.pcm.size)
            assertTrue(single in 960_028L..1_000_000L)
            remote.reads.clear()
            remote.received = 0
            assertArrayEquals(main.pcm(5731, main.size) + next.pcm(0, 2467), read(lines.getValue(1)))
            assertEquals(2, remote.pcm.size)
            assertTrue(remote.received in 1_920_056L..2_000_000L)
            println("Synthetic encrypted bytes: stored=$bytes one=$single two=" + remote.received)
        }
    }

    @Test fun s3AndWebDavBothUseTheRealHttpAdapterAndOnlyReadAfterTheManualRequest() {
        for (provider in Provider.entries) with(Fixture()) {
            val account = CloudAccount(provider, "https://storage.example", "fixture", "test", "sample-bucket", "auto")
            val reads = mutableListOf<String>()
            val transport = HttpPhoneStorage(account) { url ->
                object : HttpURLConnection(url) {
                    val name = url.path.substringAfterLast('/')
                    val out = ByteArrayOutputStream()
                    override fun getOutputStream() = out
                    override fun getResponseCode(): Int {
                        check(getRequestProperty("Authorization").startsWith(
                            if (provider == Provider.S3) "AWS4-HMAC-SHA256 " else "Basic "))
                        check(!useCaches)
                        if (requestMethod == "PUT") {
                            remote.objects[name] = out.toByteArray()
                            return 201
                        }
                        check(requestMethod == "GET")
                        reads.add(name)
                        return if (name in remote.objects) 200 else 404
                    }
                    override fun getContentLengthLong() = remote.objects.getValue(name).size.toLong()
                    override fun getInputStream() = remote.objects.getValue(name).inputStream()
                    override fun getHeaderField(field: String?) = null
                    override fun connect() {}
                    override fun disconnect() {}
                    override fun usingProxy() = false
                }
            }
            save(storage = transport)
            reads.clear()
            val line = lines.getValue(0)
            assertTrue(reads.isEmpty())
            PhoneBackup(transport, key).use { reader ->
                reader.readLine(line, { it(access) }) { assertArrayEquals(first.pcm(733, 1608), it) }
            }
            assertEquals(1, reads.count { "-pcm-" in it })
            assertEquals(1, reads.count { "-point-" in it })
            assertEquals(2, reads.count { it.endsWith("-index") })
            assertEquals(4, reads.size)
        }
    }

    @Test fun revokeWhileTheLastIndexReadIsInFlightPreventsAnyHandoff() {
        with(Fixture()) {
            save()
            val line = lines.getValue(1)
            val waiting = CountDownLatch(1)
            val resume = CountDownLatch(1)
            val lock = Any()
            var allowed = true
            var delivered = false
            remote.onRead = { name ->
                if (name == remote.index && remote.pcm.isNotEmpty()) {
                    waiting.countDown()
                    check(resume.await(5, TimeUnit.SECONDS))
                }
            }
            val result = FutureTask {
                assertThrows(CloudFailure::class.java) {
                    PhoneBackup(remote, key).use { reader ->
                        reader.readLine(line, { grant ->
                            synchronized(lock) {
                                if (allowed) grant(access)
                            }
                        }) { delivered = true }
                    }
                }.issue
            }
            Thread(result, "synthetic-backup").start()
            try {
                assertTrue(waiting.await(5, TimeUnit.SECONDS))
                synchronized(lock) { allowed = false }
            } finally { resume.countDown() }
            assertEquals(CloudIssue.CHANGED, result.get(5, TimeUnit.SECONDS))
            assertFalse(delivered)
            assertEquals(2, remote.pcm.size)
        }
    }
}
