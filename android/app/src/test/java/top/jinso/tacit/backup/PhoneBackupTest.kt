package top.jinso.tacit.backup

import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.time.Instant
import java.time.ZoneId
import java.util.concurrent.CancellationException
import java.util.zip.ZipInputStream
import kotlin.random.Random
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.core.Secrets
import top.jinso.tacit.data.PhoneExportRow
import top.jinso.tacit.data.readCloudPhoneArchive
import top.jinso.tacit.data.writePhoneArchive

class PhoneBackupTest {
    @get:Rule val temp = TemporaryFolder()

    private val key = newPhoneBackupKey()
    private val scope = PhoneScope.All
    private val date = 1_796_000_000_000L
    private val body = Random(7).nextBytes(1_100_012)
    private val speech = Random(11).nextBytes(32_000)
    private val local = { "phone.one" }
    private val other = { "new.zero" }

    private class Store : PhoneStorage {
        val objects = mutableMapOf<String, ByteArray>()
        val puts = mutableListOf<String>()
        var tagged = true
        var version: String? = null
        var beforePut: (String) -> Unit = {}
        var delayIndex = false
        var lastIndexPrecondition: String? = null
        var lateIndex: (() -> Boolean)? = null
        var afterPut: (String) -> Unit = {}
        var beforeRead: (String) -> Unit = {}
        var beforeDelete: (String) -> Unit = {}
        val deletes = mutableListOf<String>()
        override fun delete(name: String, tag: String, version: String?) {
            beforeDelete(name)
            cloudCheck(sha256(objects.getValue(name)).hexText() == tag, CloudIssue.CHANGED)
            objects.remove(name)
            deletes += name
        }
        override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
            beforeRead(name)
            return objects[name]?.let {
                cloudCheck(head || it.size <= limit)
                RemoteBytes(if (head) byteArrayOf() else it, if (tagged) sha256(it).hexText() else null, it.size.toLong(), version)
            }
        }
        override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
            if (name.endsWith("-index")) lastIndexPrecondition = priorTag
            beforePut(name)
            if (delayIndex && name.endsWith("-index")) {
                delayIndex = false
                lateIndex = {
                    val matches = (!create || name !in objects) &&
                        (priorTag == null || read(name, 0, true)?.tag == priorTag)
                    if (matches) objects[name] = bytes
                    matches
                }
                throw CloudFailure(CloudIssue.OFFLINE)
            }
            if (create) assertFalse(objects.containsKey(name))
            if (priorTag != null) assertEquals(priorTag, sha256(objects.getValue(name)).hexText())
            objects[name] = bytes
            puts += name
            afterPut(name)
        }
    }
    private val storage = Store()
    private val receipts = mutableMapOf<String, ByteArray>()
    private val journal = object : PhoneIndexJournal {
        override fun idsStartingWith(prefix: String) = receipts.keys.filter { it.startsWith(prefix) }
        override fun read(id: String) = receipts[id]?.copyOf()
        override fun remember(id: String, receipt: ByteArray) {
            check(id !in receipts)
            receipts[id] = receipt.copyOf()
        }
        override fun forget(id: String) { receipts.remove(id) }
    }
    private fun journaledBackup() = PhoneBackup(storage, key, journal = journal)
    private fun save(backup: PhoneBackup, now: Long = date, epoch: String = local(), verify: () -> Unit = {}) =
        backup.save(scope, epoch, { it.write(body) }, { listOf(PhoneClip(now) { speech.copyOf() }) }, verify, now)

    private fun failed(issue: CloudIssue, block: () -> Unit) {
        val error = assertThrows(CloudFailure::class.java) { block() }
        assertEquals(issue, error.issue)
        assertFalse(error.message.orEmpty().contains(key))
        assertTrue(temp.root.list().orEmpty().isEmpty())
    }

    @Test fun newProfileIncludesPrivateTextAndRecordings() {
        val profile = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", "test"), key)
        assertTrue(profile.scope.privateText)
        assertTrue(profile.scope.audio)
        assertEquals(PhoneScope.All, PhoneProfile.from(profile.json()).scope)
    }

    @Test fun selectingADayReadsOnlyItsAudioKeepsRepeatedClipsAndNeverFallsBackToAnotherPoint() {
        val store = Store()
        val midnight = Instant.parse("2026-12-31T16:00:00Z").toEpochMilli()
        val zone = ZoneId.of("Asia/Taipei")
        val samples = speech.copyOf()
        PhoneBackup(store, key).use { backup ->
            val point = backup.save(scope, local(), { it.write(body) }, { listOf(
                PhoneClip(midnight - 1) { ByteArray(400) { 32 } },
                PhoneClip(midnight) { samples.copyOf() }, PhoneClip(midnight + 60_000) { samples.copyOf() },
            ) }, {}, date)
            val reads = mutableListOf<String>()
            store.beforeRead = { reads.add(it) }
            val days = backup.recordingDays(point, other, zone)
            assertEquals(listOf("2027-01-01", "2026-12-31"), days.map { it.date.toString() })
            assertEquals(listOf(2, 1), days.map { it.clips })
            assertTrue(reads.none { "-pcm-" in it || "-text-" in it })
            val missing = store.objects.keys.single { it.endsWith(days.last().ids.single()) }
            store.objects.remove(missing)
            val out = ByteArrayOutputStream()
            backup.exportAudio(temp.root, point, other, days.first()) { out }
            assertEquals(1, reads.count { "-pcm-" in it })
            assertTrue(reads.none { "-text-" in it || it == missing })
            ZipInputStream(out.toByteArray().inputStream()).use { zip ->
                repeat(2) {
                    assertTrue(zip.nextEntry.name.endsWith(".wav"))
                    assertArrayEquals(samples, zip.readBytes().copyOfRange(44, 44 + samples.size))
                }
                assertNull(zip.nextEntry)
            }
            failed(CloudIssue.MISSING) {
                backup.exportAudio(temp.root, point, other, days.last()) { error("Missing date exported") }
            }
            failed(CloudIssue.CHANGED) {
                backup.exportAudio(temp.root, point, { "phone.new" }, days.first()) { error("Stale data exported") }
            }
            val different = backup.save(scope, local(), { it.write(body) }, {
                listOf(PhoneClip(midnight) { samples.copyOf() })
            }, {}, date + 1000)
            failed(CloudIssue.CHANGED) {
                backup.exportAudio(temp.root, different, other, days.first()) { error("Wrong date exported") }
            }
        }
    }

    @Test fun identicalWebDavCatalogCanAcquireAStrongValidatorBeforePublication() {
        PhoneBackup(storage, key).use { backup ->
            val first = save(backup)
            val old = sha256(storage.objects.entries.single { it.key.endsWith("-index") }.value).hexText()
            var reads = 0
            storage.beforeRead = { name ->
                // Apache may return a weak ETag immediately after an upload.
                // A subsequent GET of the very same bytes returns a strong ETag.
                if (name.endsWith("-index")) storage.tagged = ++reads > 1
            }
            val next = save(backup, date + 1000)
            assertEquals(old, storage.lastIndexPrecondition)
            assertEquals(listOf(next, first), backup.points())
        }
    }

    @Test fun strongIndexPreconditionCannotDisappearDuringTheSameUpload() {
        journaledBackup().use { backup ->
            val first = save(backup)
            var reads = 0
            storage.beforeRead = { name ->
                if (name.endsWith("-index")) storage.tagged = ++reads == 1
            }
            failed(CloudIssue.CHANGED) { save(backup, date + 1) }
            assertEquals(listOf(first), backup.points())
        }
    }

    @Test fun staleUploadLandsLastDuringShutdown() = bothRequestsFinishOffline(uploadLast = true)

    @Test fun revocationLandsLastDuringShutdown() = bothRequestsFinishOffline(uploadLast = false)

    private fun bothRequestsFinishOffline(uploadLast: Boolean) {
        storage.tagged = false
        journaledBackup().use { save(it) }
        storage.delayIndex = true
        failed(CloudIssue.OFFLINE) { journaledBackup().use { save(it, date + 1) } }
        val upload = checkNotNull(storage.lateIndex)
        storage.delayIndex = true
        fun replacement() = journaledBackup().use { save(it, date + 2, "phone.two") }
        failed(CloudIssue.OFFLINE) { replacement() }
        val revoke = checkNotNull(storage.lateIndex)
        // The phone is off for BOTH writes. No process has observed the first
        // one, so it cannot be assumed safe to publish another point yet.
        assertTrue(if (uploadLast) revoke() && upload() else upload() && revoke())
        repeat(2) {
            failed(CloudIssue.CHANGED) { replacement() }
            PhoneBackup(storage, key).use { reader -> assertTrue(reader.points().isEmpty()) }
            assertTrue(receipts.isNotEmpty())
        }
    }

    @Test fun freshlyTrimmedCatalogMayReturnOneWeakReadBeforeTheFirstDelete() {
        journaledBackup().use { client ->
            save(client)
            val latest = save(client, date + 1)
            val plan = client.preview(1, local(), latest.time)
            var fresh = false
            storage.afterPut = { if (it.endsWith("-index")) fresh = true }
            storage.beforeRead = { name ->
                storage.tagged = !fresh || !name.endsWith("-index")
                if (!storage.tagged) fresh = false
            }
            client.cleanup(plan, local(), latest.time) {}
            assertTrue(storage.deletes.isNotEmpty())
            assertEquals(listOf(latest), client.points())
            assertArrayEquals(body, client.restoreText(temp.root, latest, other) { it.readBytes() })
        }
    }

    @Test fun interruptedCleanupCannotDeleteAnUnconfirmedPoint() = resumeCleanup(landed = true)

    @Test fun resumedCleanupFencesAConditionalUploadBeforeDeletingItsBlocks() = resumeCleanup(landed = false)

    private fun resumeCleanup(landed: Boolean) {
        var pending: ByteArray? = null
        val cleanup = PhoneCleanupJournal({ pending }) { pending = it }
        fun write(id: Int, time: Long) = journaledBackup().use { writer ->
            writer.save(scope, local(), { it.write(id) }, { emptyList() }, {}, time, cleanupJournal = cleanup)
        }
        val first = write(7, date)
        val kept = write(8, date + 1)
        storage.beforeDelete = { throw CloudFailure(CloudIssue.OFFLINE) }
        journaledBackup().use { client ->
            val plan = client.preview(1, local(), kept.time)
            failed(CloudIssue.PARTIAL) { client.cleanup(plan, local(), kept.time, persist = cleanup.persist) {} }
        }
        storage.beforeDelete = {}
        if (landed) storage.afterPut = { if (it.endsWith("-index")) throw CloudFailure(CloudIssue.OFFLINE) }
        else storage.delayIndex = true
        failed(CloudIssue.OFFLINE) { write(7, date + 2) }
        storage.afterPut = {}
        journaledBackup().use { client ->
            assertEquals(listOf(kept), client.points())
            fun finish() {
                val retry = client.preview(1, local(), kept.time, pending)
                client.cleanup(retry, local(), kept.time, pending, cleanup.persist) {}
            }
            if (landed) failed(CloudIssue.CHANGED) { finish() } else finish()
        }
        if (!landed) assertFalse(checkNotNull(storage.lateIndex).invoke())
        PhoneBackup(storage, key).use { reader ->
            val points = reader.points()
            assertEquals(if (landed) listOf(first.copy(time = date + 2), kept) else listOf(kept), points)
            for (point in points) {
                val content = reader.restoreText(temp.root, point, other) { it.readBytes() }
                assertArrayEquals(byteArrayOf(if (point == kept) 8 else 7), content)
            }
        }
    }

    @Test fun encryptedMultipleBlocksArePortableAndUnchangedRecordingsAreReused() {
        assertFalse(Secrets.redact(key).text.contains(key.substringAfter('=')))
        val p = PhoneBackup(storage, key).use { save(it) }
        PhoneBackup(storage, key).use { backup ->
            val p2 = save(backup, date + 1000)
            assertEquals(listOf(p2, p), backup.points())
            assertTrue(p.scope.privateText)
            assertTrue(p.scope.audio)
            assertEquals(1, storage.puts.count { "-pcm-" in it })
            assertEquals(2, storage.puts.count { "-text-" in it })
            assertArrayEquals(body, backup.restoreText(temp.root, p, other) { it.readBytes() })
            val output = ByteArrayOutputStream()
            backup.exportAudio(temp.root, p, other) { output }
            ZipInputStream(output.toByteArray().inputStream()).use {
                assertTrue(it.nextEntry.name.endsWith("-0.wav"))
                val wav = it.readBytes()
                assertEquals("RIFF", String(wav, 0, 4))
                assertArrayEquals(speech, wav.copyOfRange(44, wav.size))
                assertNull(it.nextEntry)
            }
            val textOnly = backup.save(PhoneScope(true, false), local(), { it.write(body) },
                { error("No access to the recorder in text-only mode") }, {}, date + 2000)
            assertEquals(0, textOnly.clips)
            failed(CloudIssue.MISSING) { backup.exportAudio(temp.root, textOnly, other) { error("No document") } }
            assertTrue(backup.points().contains(p))
        }
        assertTrue(storage.objects.keys.all { it.matches(Regex("tacit-phone-v1-[a-f0-9]{32}-(index|(text|point|pcm)-[a-f0-9]{64})")) })
        storage.objects.values.forEach {
            val stored = it.toString(Charsets.ISO_8859_1)
            assertFalse(stored.contains(local()))
            assertFalse(stored.contains(key))
            assertFalse(stored.contains(speech.copyOf(32).toString(Charsets.ISO_8859_1)))
            assertFalse(stored.contains(body.copyOf(32).toString(Charsets.ISO_8859_1)))
        }
        assertTrue(temp.root.list().orEmpty().isEmpty())
    }

    @Test fun dryRunUsesRealTextReaderAndChecksEvenTheLastRecordingWithoutWriting() {
        val rows = File("../../schema/fixtures/phone-export/records.jsonl").readLines()
        val point = PhoneBackup(storage, key).use { client ->
            client.save(PhoneScope.All, local(), { out ->
                writePhoneArchive({ out }, {}, "android-fixture", true, ZoneId.of("UTC"), Instant.EPOCH,
                    { rows.asSequence().map { PhoneExportRow(JSONObject(it), false, false, false) } }, cloudSnapshot = true)
            }, { listOf(PhoneClip(date) { speech.copyOf() }, PhoneClip(date + 1000) { speech.reversedArray() }) }, {})
        }
        val written = storage.puts.size
        PhoneBackup(storage, key).use { reader ->
            val inspection = reader.inspectRecovery(temp.root, point, other)
            assertEquals(rows.size, inspection.records)
            assertEquals(2, inspection.point.clips)
            assertTrue(temp.root.list().orEmpty().isEmpty())
            val name = storage.puts.last { "-pcm-" in it }
            val original = storage.objects.remove(name)!!
            failed(CloudIssue.MISSING) { reader.inspectRecovery(temp.root, point, other) }
            // Text is still independently recoverable after a missing audio block.
            assertTrue(reader.restoreText(temp.root, point, other) { it.readBytes() }.isNotEmpty())
            storage.objects[name] = original.copyOf().also { it[28] = (it[28].toInt() xor 1).toByte() }
            failed(CloudIssue.INVALID) { reader.inspectRecovery(temp.root, point, other) }
            storage.objects[name] = original
            var count = 0
            failed(CloudIssue.CHANGED) {
                reader.inspectRecovery(temp.root, point) { if (++count < 4) local() else "phone.two" }
            }
        }
        assertEquals(written, storage.puts.size)
        assertTrue(storage.deletes.isEmpty())
    }

    @Test fun existingCloudPointWithVersionOneTextRemainsIndependentOfAFileBackup() {
        val rows = File("../../schema/fixtures/phone-export/records.jsonl").readLines()
        val point = PhoneBackup(storage, key).use { client ->
            client.save(PhoneScope(false, false), local(), { out ->
                writePhoneArchive({ out }, {}, "android-fixture", false, ZoneId.of("UTC"), Instant.EPOCH,
                    { rows.asSequence().map { PhoneExportRow(JSONObject(it), false, false, false) } })
            }, { error("Opened recordings") }, {})
        }
        val prior = storage.objects.mapValues { sha256(it.value).hexText() }
        val output = ByteArrayOutputStream()
        val document = PhoneBackupDocument(temp.root, local)
        val fileKey = newPhoneBackupKey()
        val target = PhoneDocumentTarget({ output }, { output.toByteArray().inputStream() }) { error("Discarded document") }
        document.save(fileKey, target, local(), { it.write(body) }, { emptyList() }, {}, {})
        failed(CloudIssue.INVALID) {
            document.read(key, { output.toByteArray().inputStream() }, DocumentPart.PREVIEW, null) { _, _ ->
                error("Cloud key opened a file")
            }
        }
        PhoneBackup(storage, key).use { client ->
            assertEquals(listOf(point), client.points())
            val result = client.restoreText(temp.root, point, other) { input ->
                readCloudPhoneArchive({ input }, temp.root, publish = { it() }) { archived ->
                    assertEquals(top.jinso.tacit.data.PhoneArchiveState.NORMAL, archived.state)
                    true
                }
            }
            assertEquals(rows.size, result.imported)
        }
        assertEquals(prior, storage.objects.mapValues { sha256(it.value).hexText() })
    }

    @Test fun corruptedOrMissingObjectAndWrongKeyDoNotProducePartialOutput() {
        val point = PhoneBackup(storage, key).use { save(it) }
        failed(CloudIssue.INVALID) { PhoneBackup(storage, "bad") }
        failed(CloudIssue.MISSING) { PhoneBackup(storage, newPhoneBackupKey()).use { it.points() } }
        PhoneBackup(storage, key).use { backup ->
            val textName = storage.objects.keys.last { "-text-" in it }
            val block = storage.objects.remove(textName)!!
            failed(CloudIssue.MISSING) { backup.restoreText(temp.root, point, other) { error("No import") } }
            storage.objects[textName] = block
            block[3] = block[3].inc()
            failed(CloudIssue.INVALID) { backup.restoreText(temp.root, point, other) { error("No import") } }
            val clip = storage.objects.entries.single { "-pcm-" in it.key }.value
            clip[0] = clip[0].inc()
            failed(CloudIssue.INVALID) { backup.exportAudio(temp.root, point, local) { error("No export") } }
            val index = storage.objects.entries.single { it.key.endsWith("-index") }.value
            index[2] = index[2].inc()
            failed(CloudIssue.INVALID) { backup.points() }
            failed(CloudIssue.INVALID) { save(backup) }
        }
    }

    @Test fun pendingAudioDoesNotRestoreARevokedPointOrDowngradeTheBackupToTextOnly() {
        val account = CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", "test")
        val prior = PhoneBackup(storage, key).use { save(it) }
        var profile = PhoneProfile(account, key).updated(100, prior)
        PhoneBackup(storage, key, onEmptyCatalog = { profile = profile.withoutRestorePoint() }).use { backup ->
            val blocked = { throw CloudFailure(CloudIssue.AUDIO_CLEANUP) }
            val writes = storage.puts.size
            failed(CloudIssue.AUDIO_CLEANUP) { backup.estimate(scope, local(), { it.write(body) }, blocked) }
            assertEquals(writes, storage.puts.size)
            assertEquals(prior.time, profile.last)
            failed(CloudIssue.AUDIO_CLEANUP) {
                backup.save(scope, "phone.two", { it.write(body) }, blocked, {}, date + 500)
            }
            assertTrue(backup.points().isEmpty())
            assertEquals(0L, profile.last)
            val failed = profile.updated(backup.uploaded, failure = CloudIssue.AUDIO_CLEANUP)
            val json = failed.json()
            assertEquals(CloudIssue.CHANGED, CloudIssue.valueOf(json.getString("issue")))
            profile = PhoneProfile.from(json)
            assertEquals(CloudIssue.AUDIO_CLEANUP, profile.issue)
            assertEquals(scope, profile.scope)
            assertEquals(failed.uploadedThisMonth(), profile.uploadedThisMonth())
            // Cleanup can recover for the estimate and block again before the actual backup.
            val beforeEstimate = storage.puts.size
            val usage = backup.estimate(scope, "phone.two", { it.write(body) },
                { listOf(PhoneClip(date) { speech.copyOf() }) })
            assertEquals(0, usage.versions)
            assertTrue(usage.upload > 0)
            assertEquals(beforeEstimate, storage.puts.size)
            assertTrue(backup.points().isEmpty())
            failed(CloudIssue.AUDIO_CLEANUP) {
                backup.save(scope, "phone.two", { it.write(body) }, blocked, {}, date + 750)
            }
            assertTrue(backup.points().isEmpty())
            val text = backup.save(PhoneScope(false, false), "phone.two", { it.write(body) }, blocked, {}, date + 1000,
                verifyAudio = blocked)
            assertEquals(0, text.clips)
            val restored = save(backup, date + 1500, "phone.two")
            val updated = profile.updated(0, restored).json()
            assertFalse(updated.has("audioCleanup"))
            assertNull(PhoneProfile.from(updated).issue)
            assertEquals(restored.time, PhoneProfile.from(updated).last)
        }
        assertEquals(CloudIssue.LOCAL, java.io.IOException().cloudIssue())
        assertEquals(CloudIssue.CHANGED, top.jinso.tacit.data.PhoneArchiveChanged().cloudIssue())
    }

    @Test fun audioDeletionDuringTheRemoteBlockLookupStopsThePendingUpload() {
        PhoneBackup(storage, key).use { backup ->
            var deleting = false
            storage.beforeRead = { if ("-pcm-" in it) deleting = true }
            failed(CloudIssue.AUDIO_CLEANUP) {
                backup.save(scope, local(), { it.write(body) }, { listOf(PhoneClip(date) { speech.copyOf() }) },
                    verify = {}, verifyAudio = { cloudCheck(!deleting, CloudIssue.AUDIO_CLEANUP) })
            }
            assertTrue(deleting)
            assertTrue(storage.puts.any { "-text-" in it })
            assertFalse(storage.puts.any { "-pcm-" in it || "-point-" in it || it.endsWith("-index") })
        }
    }

    @Test fun audioDeletionDuringTheFinalCatalogReadPreventsPublication() {
        journaledBackup().use { backup ->
            val prior = save(backup)
            var deleting = false
            storage.beforePut = { name ->
                if ("-point-" in name) storage.beforeRead = { if (it.endsWith("-index")) deleting = true }
            }
            failed(CloudIssue.AUDIO_CLEANUP) {
                save(backup, date + 1) { cloudCheck(!deleting, CloudIssue.AUDIO_CLEANUP) }
            }
            assertTrue(deleting)
            assertEquals(1, storage.puts.count { it.endsWith("-index") })
            assertEquals(listOf(prior), backup.points())
        }
    }

    @Test fun audioDeletionDuringPublicationWithdrawsOnlyTheNewPoint() {
        journaledBackup().use { backup ->
            val prior = save(backup)
            var deleting = false
            storage.beforePut = { if (it.endsWith("-index")) deleting = true }
            failed(CloudIssue.AUDIO_CLEANUP) {
                save(backup, date + 1) { cloudCheck(!deleting, CloudIssue.AUDIO_CLEANUP) }
            }
            assertTrue(deleting)
            assertEquals(listOf(prior), backup.points())
            assertArrayEquals(body, backup.restoreText(temp.root, prior, other) { it.readBytes() })
        }
    }

    @Test fun lostPublicationReplyCannotReinstateAnOlderGenerationDuringAudioCleanup() {
        journaledBackup().use { backup ->
            val old = save(backup)
            var deleting = false
            storage.afterPut = { name ->
                // The first index changes the epoch. Only the replacement upload loses its reply.
                if (name.endsWith("-index") && storage.puts.count { it.endsWith("-index") } == 3) {
                    deleting = true
                    throw CloudFailure(CloudIssue.OFFLINE)
                }
            }
            failed(CloudIssue.AUDIO_CLEANUP) {
                save(backup, date + 1, "phone.two") { cloudCheck(!deleting, CloudIssue.AUDIO_CLEANUP) }
            }
            assertTrue(deleting)
            assertTrue(backup.points().isEmpty())
            failed(CloudIssue.CHANGED) { backup.checkPoint(old, other) }
            val text = backup.save(PhoneScope(true, false), "phone.two", { it.write(body) },
                { error("Text-only backups must not open recordings") }, {})
            assertEquals(listOf(text), backup.points())
        }
    }

    @Test fun aTimedOutIndexArrivingAfterTheCompensationReadIsNeverCarriedForward() {
        storage.tagged = false
        val prior = journaledBackup().use { save(it) }
        storage.delayIndex = true
        journaledBackup().use { original ->
            assertThrows(CloudFailure::class.java) {
                save(original, date + 1) { cloudCheck(storage.lateIndex == null, CloudIssue.AUDIO_CLEANUP) }
            }
            assertEquals(listOf(prior), original.points())
        }
        // A second visit while the server still reports the predecessor must not
        // throw away our only evidence. Some WebDAV servers cannot fence late PUTs.
        journaledBackup().use {
            it.revokeStale(local())
            failed(CloudIssue.CHANGED) { save(it, date + 100) }
        }
        assertTrue(checkNotNull(storage.lateIndex).invoke())
        val interrupted = PhoneBackup(storage, key).use { it.points().first() }
        assertEquals(date + 1, interrupted.time)
        val fresh = journaledBackup().use { retry ->
            assertEquals(listOf(prior), retry.points())
            save(retry, date + 2)
        }
        PhoneBackup(storage, key).use { reader ->
            assertEquals(listOf(fresh, prior), reader.points())
            failed(CloudIssue.CHANGED) {
                reader.exportAudio(temp.root, interrupted, other) { error("Stale WAV") }
            }
        }
    }

    @Test fun noSuccessAfterDeletionUntilALateUnconditionalIndexCanBeRevoked() {
        storage.tagged = false
        // Re-open both the client and the opaque journal from disk on every run.
        val directory = temp.newFolder()
        fun restart() = PhoneBackup(storage, key, journal = object : PhoneIndexJournal {
            override fun idsStartingWith(prefix: String) = directory.list().orEmpty().filter { it.startsWith(prefix) }
            override fun read(id: String) = directory.resolve(id).takeIf(File::exists)?.readBytes()
            override fun remember(id: String, receipt: ByteArray) {
                val file = directory.resolve(id)
                check(file.createNewFile())
                file.writeBytes(receipt)
            }
            override fun forget(id: String) { directory.resolve(id).delete() }
        })
        val first = restart().use { save(it) }
        storage.delayIndex = true
        val timeout = assertThrows(CloudFailure::class.java) { restart().use { save(it, date + 1) } }
        assertEquals(CloudIssue.OFFLINE, timeout.issue)
        val next = "phone.two"
        fun replacement() = restart().use { writer ->
            writer.save(PhoneScope(true, false), next, { it.write(73) }, { error("No recordings") }, {}, date + 2)
        }
        val attempt = runCatching { replacement() }
        PhoneBackup(storage, key).use { assertTrue(it.points().isEmpty()) }
        assertTrue(checkNotNull(storage.lateIndex).invoke())
        PhoneBackup(storage, key).use { reader ->
            assertEquals(listOf(date + 1, first.time), reader.points().map { it.time })
            assertEquals("The stale index overwrote a reported success", CloudIssue.CHANGED,
                (attempt.exceptionOrNull() as? CloudFailure)?.issue)
        }
        val confirmed = replacement()
        assertTrue(directory.list()!!.isEmpty())
        assertTrue(directory.delete())
        PhoneBackup(storage, key).use { reader ->
            assertEquals(listOf(confirmed), reader.points())
            failed(CloudIssue.CHANGED) { reader.checkPoint(first, other) }
            assertEquals(73, reader.restoreText(temp.root, confirmed, other) { it.read() })
        }
    }

    @Test fun anOlderConditionalIndexCannotOverwriteASuccessfulRevocation() {
        journaledBackup().use { save(it) }
        storage.delayIndex = true
        failed(CloudIssue.OFFLINE) { journaledBackup().use { save(it, date + 1) } }
        val confirmed = journaledBackup().use { save(it, date + 2, "phone.two") }
        assertFalse(checkNotNull(storage.lateIndex).invoke())
        PhoneBackup(storage, key).use { reader ->
            assertEquals(listOf(confirmed), reader.points())
            assertArrayEquals(body, reader.restoreText(temp.root, confirmed, other) { it.readBytes() })
        }
    }

    @Test fun failedRevocationAndUploadMayBothArriveAfterRestart() {
        storage.tagged = false
        journaledBackup().use { save(it) }
        storage.delayIndex = true
        failed(CloudIssue.OFFLINE) { journaledBackup().use { save(it, date + 1) } }
        val upload = checkNotNull(storage.lateIndex)
        storage.delayIndex = true
        val next = "phone.two"
        fun replacement() = journaledBackup().use { save(it, date + 2, next) }
        failed(CloudIssue.OFFLINE) { replacement() }
        val revoke = checkNotNull(storage.lateIndex)
        assertTrue(upload())
        failed(CloudIssue.CHANGED) { replacement() }
        assertTrue(revoke())
        val confirmed = replacement()
        PhoneBackup(storage, key).use { assertEquals(listOf(confirmed), it.points()) }
    }

    @Test fun timeoutOfAnUnconditionalB2RetryIsNotFencedByTheOriginalTag() {
        val prior = journaledBackup().use { save(it) }
        val fallback = object : PhoneStorage by storage {
            override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
                if (name.endsWith("-index")) {
                    assertNotNull(priorTag)
                    checkNotNull(beforeRetry).invoke()
                }
                storage.put(name, bytes)
            }
        }
        storage.delayIndex = true
        failed(CloudIssue.OFFLINE) { PhoneBackup(fallback, key, journal = journal).use { save(it, date + 1) } }
        failed(CloudIssue.CHANGED) { journaledBackup().use { save(it, date + 2) } }
        assertTrue(checkNotNull(storage.lateIndex).invoke())
        val confirmed = journaledBackup().use { save(it, date + 3) }
        PhoneBackup(storage, key).use { assertEquals(listOf(confirmed, prior), it.points()) }
        assertTrue(receipts.isEmpty())
    }

    @Test fun aTimedOutTextOnlyFirstEnableCannotRaceItsRetryOrEnableAnotherProfile() {
        storage.tagged = false
        storage.delayIndex = true
        var commits = 0
        fun enable() = journaledBackup().use { writer ->
            writer.save(PhoneScope(true, false), local(), { it.write(7) }, { error("No recordings") }, {},
                commit = { _, id ->
                    assertNotNull(journal.read(id))
                    commits++
                    journal.forget(id)
                })
        }
        failed(CloudIssue.OFFLINE) { enable() }
        failed(CloudIssue.CHANGED) { enable() }
        assertEquals(0, commits)
        assertTrue(checkNotNull(storage.lateIndex).invoke())
        journaledBackup().use { it.withdrawUnconfirmed(checkNotNull(it.restoreList().interruptedIndex)) }
        assertEquals(0, commits)
        assertTrue(receipts.isEmpty())
        val confirmed = enable()
        assertEquals(1, commits)
        PhoneBackup(storage, key).use { assertEquals(listOf(confirmed), it.points()) }
        assertTrue(receipts.isEmpty())
    }

    @Test fun repairingAnInterruptedUploadCannotRepublishAnOlderDeletionGeneration() {
        val first = journaledBackup().use { save(it) }
        var sent = false
        storage.afterPut = { if (it.endsWith("-index")) sent = true }
        journaledBackup().use { writer ->
            assertThrows(CancellationException::class.java) {
                save(writer, date + 1) { if (sent) throw CancellationException() }
            }
        }
        storage.afterPut = {}
        val count = storage.puts.size
        val original = receipts.keys.toSet()
        assertEquals(1, original.size)
        // A local deletion happens while re-reading the predecessor. A repair
        // may still hide the old points, but must not republish any of them.
        PhoneBackup(storage, key, journal = journal, currentEpoch = other).use { client ->
            failed(CloudIssue.CHANGED) { client.revokeStale(local()) }
            assertEquals(count, storage.puts.size)
            assertEquals(original, receipts.keys)
            assertEquals(listOf(first), client.points())
            client.revokeStale(other())
            assertTrue(client.points().isEmpty())
        }
        assertTrue(receipts.isEmpty())
    }

    private fun interruptFirstPublication(): String {
        var sent = false
        storage.afterPut = { if (it.endsWith("-index")) sent = true }
        journaledBackup().use { writer ->
            assertThrows(CancellationException::class.java) {
                save(writer) { if (sent) throw CancellationException() }
            }
        }
        storage.afterPut = {}
        return journaledBackup().use { writer ->
            val before = storage.puts.size
            val catalog = writer.restoreList()
            assertEquals(before, storage.puts.size)
            assertTrue(catalog.points.isEmpty())
            checkNotNull(catalog.interruptedIndex)
        }
    }

    @Test fun firstUploadKeepsItsReceiptIfTheServerSignsOffButReadbackFails() {
        storage.afterPut = { name ->
            if (name.endsWith("-index")) storage.beforeRead = { throw CloudFailure(CloudIssue.OFFLINE) }
        }
        journaledBackup().use { writer ->
            assertEquals(CloudIssue.OFFLINE, assertThrows(CloudFailure::class.java) { save(writer) }.issue)
        }
        storage.beforeRead = {}
        storage.afterPut = {}
        journaledBackup().use { retry ->
            val interrupted = retry.restoreList()
            assertTrue(interrupted.points.isEmpty())
            retry.withdrawUnconfirmed(checkNotNull(interrupted.interruptedIndex))
        }
        PhoneBackup(storage, key).use { reader -> assertTrue(reader.points().isEmpty()) }
        assertTrue(receipts.isEmpty())
    }

    @Test fun aRefusedIndexPutLeavesNoReceiptAndCanBeRetried() {
        val account = CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", "test")
        val refusals = mapOf(403 to CloudIssue.ACCESS, 412 to CloudIssue.CHANGED,
            423 to CloudIssue.OFFLINE, 429 to CloudIssue.LIMITED, 507 to CloudIssue.FULL)
        for ((status, issue) in refusals) {
            val http = HttpPhoneStorage(account) { url ->
                object : HttpURLConnection(url) {
                    override fun connect() {}
                    override fun disconnect() {}
                    override fun usingProxy() = false
                    override fun getOutputStream() = ByteArrayOutputStream()
                    override fun getResponseCode() = status
                }
            }
            storage.beforePut = { if (it.endsWith("-index")) http.put(it, byteArrayOf(1)) }
            failed(issue) { journaledBackup().use { save(it) } }
            assertTrue("HTTP $status left a pending publication", receipts.isEmpty())
            assertTrue(storage.puts.none { it.endsWith("-index") })
        }
        storage.beforePut = {}
        val saved = journaledBackup().use { save(it) }
        PhoneBackup(storage, key).use { assertEquals(listOf(saved), it.points()) }
        assertTrue(receipts.isEmpty())
    }

    @Test fun noSuccessfulProfileWithoutItsMatchingReceiptAndNoWithdrawalAfterLocalCommit() {
        journaledBackup().use { phone ->
            assertThrows(CancellationException::class.java) {
                phone.save(scope, local(), { it.write(body) }, { listOf(PhoneClip(date) { speech.copyOf() }) }, {},
                    commit = { _, id ->
                        assertNotNull(journal.read(id))
                        throw CancellationException()
                    })
            }
        }
        val saved = journaledBackup().use { phone ->
            assertNotNull(phone.restoreList().interruptedIndex)
            phone.save(scope, local(), { it.write(body) }, { listOf(PhoneClip(date + 1) { speech.copyOf() }) }, {},
                commit = { _, id ->
                    assertEquals(setOf(id), receipts.keys)
                    journal.forget(id)
                })
        }
        journaledBackup().use { assertEquals(PhoneRestoreList(listOf(saved)), it.restoreList()) }
        assertTrue(receipts.isEmpty())
    }

    @Test fun onlyTheOriginalInstallationCanWithdrawAnInterruptedFirstUploadWithTheCopiedKey() {
        val target = interruptFirstPublication()
        val attempted = PhoneBackup(storage, key).use { reader ->
            assertNull(reader.restoreList().interruptedIndex)
            assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) {
                reader.withdrawUnconfirmed(target)
            }.issue)
            reader.points().single()
        }
        val names = storage.objects.keys.toSet()
        journaledBackup().use { it.withdrawUnconfirmed(target) }
        assertEquals(names, storage.objects.keys)
        assertTrue(storage.deletes.isEmpty())
        PhoneBackup(storage, key).use { reader ->
            assertTrue(reader.points().isEmpty())
            failed(CloudIssue.CHANGED) {
                reader.exportAudio(temp.root, attempted, other) { error("Unconfirmed WAV") }
            }
        }
        journaledBackup().use { assertNull(it.restoreList().interruptedIndex) }
    }

    @Test fun staleWithdrawalConfirmationCannotAffectANewerSuccessfulBackup() {
        val target = interruptFirstPublication()
        val confirmed = journaledBackup().use { save(it, date + 1) }
        val writes = storage.puts.size
        journaledBackup().use { retry ->
            failed(CloudIssue.CHANGED) { retry.withdrawUnconfirmed(target) }
        }
        assertEquals(writes, storage.puts.size)
        PhoneBackup(storage, key).use { assertEquals(listOf(confirmed), it.points()) }
    }

    @Test fun anOfflineWithdrawalCannotBeCarriedForwardByTheNextBackup() {
        val prior = journaledBackup().use { save(it) }
        var deleting = false
        storage.afterPut = { name ->
            if (name.endsWith("-index")) {
                deleting = true
                storage.beforeRead = { throw CloudFailure(CloudIssue.OFFLINE) }
            }
        }
        journaledBackup().use { backup ->
            val failure = assertThrows(CloudFailure::class.java) {
                save(backup, date + 1) { cloudCheck(!deleting, CloudIssue.AUDIO_CLEANUP) }
            }
            assertEquals(CloudIssue.OFFLINE, failure.issue)
        }
        assertTrue(deleting)
        storage.beforeRead = {}
        storage.afterPut = {}
        journaledBackup().use { retry ->
            val before = storage.puts.size
            assertEquals(listOf(prior), retry.points())
            assertEquals(1, retry.estimate(scope, local(), { it.write(body) }, { emptyList() }).versions)
            assertEquals(before, storage.puts.size)
            val fresh = save(retry, date + 2)
            assertEquals(listOf(fresh, prior), retry.points())
            assertTrue(temp.root.list().orEmpty().isEmpty())
        }
    }

    @Test fun cancelledPublicationOfRepeatedContentKeepsTheOriginalPositionAndTime() {
        val earlier = journaledBackup().use { save(it) }
        val later = journaledBackup().use { save(it, date + 1) }
        var cancelled = false
        storage.afterPut = { if (it.endsWith("-index")) cancelled = true }
        journaledBackup().use { backup ->
            assertThrows(CancellationException::class.java) {
                backup.save(scope, local(), { it.write(body) }, { listOf(PhoneClip(date) { speech.copyOf() }) },
                    { if (cancelled) throw CancellationException() }, date + 2)
            }
        }
        storage.afterPut = {}
        // The server did accept the new index. Until the writer repairs it, another
        // device without the local receipt still sees the interrupted publication.
        val attempted = earlier.copy(time = date + 2)
        PhoneBackup(storage, key).use { assertEquals(listOf(attempted, later), it.points()) }
        journaledBackup().use { retry ->
            assertEquals(listOf(later, earlier), retry.points())
            assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) {
                retry.exportAudio(temp.root, attempted, local) { error("No output") }
            }.issue)
            assertThrows(CloudFailure::class.java) {
                retry.save(scope, local(), { it.write(1) }, { throw CloudFailure(CloudIssue.AUDIO_CLEANUP) }, {})
            }
        }
        PhoneBackup(storage, key).use { assertEquals(listOf(later, earlier), it.points()) }
        assertTrue(temp.root.list().orEmpty().isEmpty())
    }

    @Test fun aConcurrentRevocationSurvivesWithdrawalOfAnInterruptedAudioBackup() {
        journaledBackup().use { backup ->
            save(backup)
            var deleting = false
            storage.afterPut = { name ->
                if (name.endsWith("-index")) {
                    storage.afterPut = {}
                    deleting = true
                    PhoneBackup(storage, key).use { it.revokeStale("phone.two") }
                }
            }
            failed(CloudIssue.AUDIO_CLEANUP) {
                save(backup, date + 1) { cloudCheck(!deleting, CloudIssue.AUDIO_CLEANUP) }
            }
            assertTrue(deleting)
            assertTrue(backup.points().isEmpty())
            assertEquals(0, backup.estimate(scope, "phone.two", { it.write(1) }, { emptyList() }).versions)
        }
    }

    @Test fun aDamagedLocalReceiptCannotPreventRevocationOfAStaleGeneration() {
        val old = PhoneBackup(storage, key).use { save(it) }
        var cancelled = false
        storage.afterPut = { if (it.endsWith("-index")) cancelled = true }
        journaledBackup().use { backup ->
            assertThrows(CancellationException::class.java) {
                save(backup, date + 1) { if (cancelled) throw CancellationException() }
            }
        }
        storage.afterPut = {}
        receipts.values.single().let { it[0] = it[0].inc() }
        journaledBackup().use { retry ->
            assertEquals(CloudIssue.INVALID, assertThrows(CloudFailure::class.java) { retry.points() }.issue)
            failed(CloudIssue.AUDIO_CLEANUP) {
                retry.save(scope, "phone.two", { it.write(1) }, { throw CloudFailure(CloudIssue.AUDIO_CLEANUP) }, {})
            }
        }
        PhoneBackup(storage, key).use { backup ->
            assertTrue(backup.points().isEmpty())
            failed(CloudIssue.CHANGED) { backup.checkPoint(old, other) }
        }
    }

    @Test fun unreadableOutstandingUploadStillAllowsRevocationButNoNewSuccess() {
        storage.tagged = false
        journaledBackup().use { save(it) }
        storage.delayIndex = true
        failed(CloudIssue.OFFLINE) { journaledBackup().use { save(it, date + 1) } }
        receipts.values.forEach { it[0] = it[0].inc() }
        failed(CloudIssue.INVALID) { journaledBackup().use { save(it, date + 2, "phone.two") } }
        PhoneBackup(storage, key).use { assertTrue(it.points().isEmpty()) }
    }

    @Test fun anUnconfirmedLocalReceiptStopsOnlyTheNewAudioPublication() {
        val prior = journaledBackup().use { save(it) }
        PhoneBackup(storage, key, journal = object : PhoneIndexJournal by journal {
            override fun remember(id: String, receipt: ByteArray) = throw java.io.IOException("Interrupted transaction")
        })
            .use { backup ->
                val failure = assertThrows(java.io.IOException::class.java) { save(backup, date + 1) }
                assertEquals(CloudIssue.LOCAL, failure.cloudIssue())
            }
        assertEquals(1, storage.puts.count { it.endsWith("-index") })
        journaledBackup().use { retry ->
            assertEquals(listOf(prior), retry.points())
            val text = retry.save(PhoneScope(true, false), local(), { it.write(1) },
                { error("No recordings") }, {}, verifyAudio = { error("No recording check") })
            assertEquals(listOf(text, prior), retry.points())
        }
        assertTrue(temp.root.list().orEmpty().isEmpty())
    }

    @Test fun newDeletionBlocksOldRestoreEvenIfNextBackupRunsOutOfSpace() {
        PhoneBackup(storage, key).use { backup ->
            val old = save(backup)
            failed(CloudIssue.CHANGED) {
                backup.exportAudio(temp.root, old, { "phone.two" }) { error("Old recording") }
            }
            failed(CloudIssue.CHANGED) {
                save(backup, date + 500) { throw CloudFailure(CloudIssue.CHANGED) }
            }
            assertEquals(listOf(old), backup.points())
            storage.beforePut = { if (!it.endsWith("-index")) throw CloudFailure(CloudIssue.FULL) }
            failed(CloudIssue.FULL) { save(backup, date + 1000, "phone.two") }
            assertEquals(emptyList<PhonePoint>(), backup.points())
            failed(CloudIssue.CHANGED) { backup.restoreText(temp.root, old, other) { error("No resurrection") } }
        }
    }

    @Test fun revokedPointStopsBeingShownEvenWhenReplacementFailsAndReturnsAfterRetry() {
        val account = CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", "test")
        val prior = PhoneBackup(storage, key).use { save(it) }
        var saved = PhoneProfile(account, key).updated(100, prior)
        fun open() = PhoneBackup(storage, key, onEmptyCatalog = { saved = saved.withoutRestorePoint() })
        storage.beforePut = { throw CloudFailure(CloudIssue.FULL) }
        open().use { backup ->
            failed(CloudIssue.FULL) { save(backup, date + 500, "phone.two") }
            assertEquals(prior.time, saved.last)
        }
        storage.beforePut = { if (!it.endsWith("-index")) {
            assertEquals(0L, saved.last)
            throw CloudFailure(CloudIssue.FULL)
        } }
        open().use { backup ->
            failed(CloudIssue.FULL) { save(backup, date + 1000, "phone.two") }
            saved = PhoneProfile.from(saved.updated(backup.uploaded, failure = CloudIssue.FULL).json())
            assertEquals(0L, saved.last)
            assertEquals(0, saved.clips)
            assertEquals(CloudIssue.FULL, saved.issue)
            assertEquals(100L + backup.uploaded, saved.uploadedThisMonth())
        }
        // Also recognize a revocation published in a previous run.
        saved = PhoneProfile(account, key).updated(100, prior)
        open().use { backup ->
            failed(CloudIssue.FULL) { save(backup, date + 2000, "phone.two") }
            assertEquals(0L, saved.last)
            storage.beforePut = {}
            val point = save(backup, date + 3000, "phone.two")
            val restored = saved.updated(backup.uploaded, point)
            assertEquals(point.time, restored.last)
            assertEquals(point.clips, restored.clips)
            assertNull(restored.issue)
        }
    }

    @Test fun deletionDuringDownloadIsCheckedBeforePublishingTheFirstByte() {
        PhoneBackup(storage, key).use { backup ->
            val old = save(backup)
            storage.beforeRead = { name ->
                if ("-pcm-" in name) {
                    storage.beforeRead = {}
                    PhoneBackup(storage, key).use { it.revokeStale("phone.two") }
                }
            }
            failed(CloudIssue.CHANGED) { backup.exportAudio(temp.root, old, other) { error("No output") } }
        }
    }

    @Test fun estimateNeverWritesAndCountsOnlyUniqueReachableData() {
        PhoneBackup(storage, key).use { client ->
            fun estimate(first: Boolean, bytes: ByteArray) = client.estimate(scope, local(), { it.write(bytes) },
                { listOf(PhoneClip(date) { speech.copyOf() }) }, first, date)
            storage.beforeRead = { error("First estimate must not contact storage") }
            val start = estimate(true, body)
            PhoneBackup(null, newPhoneBackupKey()).use { offline ->
                val localEstimate = offline.estimate(scope, local(), { it.write(body) },
                    { listOf(PhoneClip(date) { speech.copyOf() }) }, first = true, now = date)
                assertEquals(start.added, localEstimate.added)
            }
            assertTrue(start.added > body.size + speech.size)
            assertTrue(storage.puts.isEmpty())
            storage.beforeRead = {}
            save(client)
            val used = storage.objects.values.sumOf { it.size.toLong() }
            val before = storage.puts.size
            storage.objects["unrelated"] = byteArrayOf(1)
            val unchanged = estimate(false, body)
            assertEquals(used, unchanged.used)
            assertEquals(0L, unchanged.added)
            assertEquals(storage.objects.entries.single { it.key.endsWith("-index") }.value.size.toLong(), unchanged.upload)
            val modified = estimate(false, body + byteArrayOf(1))
            assertTrue(modified.added in 1L..100_000L)
            assertEquals(before, storage.puts.size)
            assertTrue(storage.deletes.isEmpty())
        }
    }

    @Test fun cleanupKeepsSharedBlocksOtherPhonesRevokedObjectsAndRestorableHistory() {
        PhoneBackup(storage, newPhoneBackupKey()).use { save(it) }
        PhoneBackup(storage, key).use { client ->
            client.save(scope, "phone.revoked", { it.write(123) }, { emptyList() }, {}, date - 2)
            client.revokeStale(local())
            val untouched = storage.objects.filterKeys { !it.endsWith("-index") }
            client.save(scope, local(), { it.write(42) }, { listOf(PhoneClip(1) { byteArrayOf(0, 1) }) }, {}, date - 1)
            val dropped = save(client)
            val retained = save(client, date + 1)
            val latest = save(client, date + 2)
            val prior = storage.objects.toMap()
            val plan = client.preview(2, local(), latest.time)
            assertEquals(2, plan.remove)
            assertEquals(prior, storage.objects)
            client.cleanup(plan, local(), latest.time) {}
            assertEquals(plan.reclaim, storage.deletes.sumOf { prior.getValue(it).size.toLong() })
            assertEquals(4, storage.deletes.size)
            assertTrue(untouched.all { (name, bytes) -> storage.objects[name] === bytes })
            assertEquals(listOf(latest, retained), client.points())
            failed(CloudIssue.CHANGED) { client.checkPoint(dropped, local) }
            for (point in client.points()) {
                assertArrayEquals(body, client.restoreText(temp.root, point, local) { it.readBytes() })
                val zip = ByteArrayOutputStream()
                client.exportAudio(temp.root, point, other) { zip }
                ZipInputStream(zip.toByteArray().inputStream()).use {
                    assertNotNull(it.nextEntry)
                    assertArrayEquals(speech, it.readBytes().drop(44).toByteArray())
                }
            }
        }
    }

    @Test fun noCleanupForOutOfRangeKeepChangedPreviewStaleEpochOrCorruptContent() {
        PhoneBackup(storage, key).use { client ->
            save(client)
            val latest = save(client, date + 1)
            for (keep in listOf(0, -1, 100_001)) failed(CloudIssue.INVALID) { client.preview(keep, local(), latest.time) }
            assertEquals(0, client.preview(100_000, local(), latest.time).remove)
            failed(CloudIssue.CHANGED) { client.preview(1, "phone.two", latest.time) }
            val old = client.preview(1, local(), latest.time)
            val next = save(client, date + 2)
            failed(CloudIssue.CHANGED) { client.cleanup(old, local(), next.time) {} }
            val plan = client.preview(1, local(), next.time)
            val puts = storage.puts.size
            val name = storage.objects.keys.first { "-pcm-" in it }
            val original = storage.objects.remove(name)!!
            failed(CloudIssue.MISSING) { client.cleanup(plan, local(), next.time) {} }
            storage.objects[name] = original.also { it[0] = it[0].inc() }
            failed(CloudIssue.INVALID) { client.cleanup(plan, local(), next.time) {} }
            assertTrue(storage.deletes.isEmpty())
            assertEquals(puts, storage.puts.size)
        }
    }

    @Test fun publishFailureOrLostReadbackNeverStartsDeletion() {
        PhoneBackup(storage, key).use { client ->
            save(client)
            val latest = save(client, date + 1)
            val plan = client.preview(1, local(), latest.time)
            storage.beforePut = { throw CloudFailure(CloudIssue.FULL) }
            failed(CloudIssue.FULL) { client.cleanup(plan, local(), latest.time) {} }
            assertEquals(2, client.points().size)
            storage.beforePut = { storage.beforeRead = { throw CloudFailure(CloudIssue.OFFLINE) } }
            failed(CloudIssue.OFFLINE) { client.cleanup(plan, local(), latest.time) {} }
            assertTrue(storage.deletes.isEmpty())
            storage.beforeRead = {}
            assertEquals(listOf(latest), client.points())
            assertArrayEquals(body, client.restoreText(temp.root, latest, local) { it.readBytes() })
        }
    }

    @Test fun interruptedCleanupCannotRemoveSharedContentOrContinueAfterIndexChanges() {
        PhoneBackup(storage, key).use { client ->
            repeat(4) { save(client, date + it) }
            val latest = client.points().first()
            val plan = client.preview(1, local(), latest.time)
            storage.beforeDelete = {
                storage.beforeDelete = {}
                save(client, date + 4)
            }
            failed(CloudIssue.PARTIAL) { client.cleanup(plan, local(), latest.time) {} }
            assertEquals(1, storage.deletes.size)
            assertEquals(2, client.points().size)
            for (point in client.points()) assertArrayEquals(body, client.restoreText(temp.root, point, local) { it.readBytes() })
        }
    }

    @Test fun unsafeStorageAndChangesToKeptDataStopCleanup() {
        PhoneBackup(storage, key).use { client ->
            save(client)
            val latest = save(client, date + 1)
            val puts = storage.puts.size
            storage.tagged = false
            failed(CloudIssue.UNSUPPORTED) { client.preview(1, local(), latest.time) }
            assertEquals(puts, storage.puts.size)
            storage.tagged = true
            val preview = client.preview(1, local(), latest.time)
            failed(CloudIssue.CHANGED) {
                client.cleanup(preview, local(), latest.time) { throw CloudFailure(CloudIssue.CHANGED) }
            }
            assertEquals(puts, storage.puts.size)
            storage.beforePut = { storage.objects.remove(storage.objects.keys.first { "-pcm-" in it }) }
            failed(CloudIssue.PARTIAL) { client.cleanup(preview, local(), latest.time) {} }
            assertTrue(storage.deletes.isEmpty())
        }
    }

    @Test fun lateTextDeleteDoesNotBreakTheSameArchiveAfterReturningToTaipei() = lateDelete("text")

    @Test fun lateRecordingDeleteDoesNotBreakTheNextWavExport() = lateDelete("pcm")

    @Test fun lateManifestDeleteDoesNotBreakTheSameRestorePoint() = lateDelete("point")

    @Test fun unchangedVersionCannotProveALateDeleteIsHarmless() {
        storage.version = "unchanged"
        lateDelete("text")
    }

    @Test fun renewedBlocksCanAcquireStrongWebDavValidators() {
        var fresh: String? = null
        storage.afterPut = { if ("-text-" in it) fresh = it }
        storage.beforeRead = { name ->
            storage.tagged = name != fresh
            if (!storage.tagged) fresh = null
        }
        lateDelete("text")
    }

    private fun lateDelete(kind: String) {
        val record = File("../../schema/fixtures/phone-export/records.jsonl").readLines().first()
        val audio = kind == "pcm"
        var pending: ByteArray? = null
        fun backUp(zone: String, time: Long) = journaledBackup().use { client ->
            client.save(PhoneScope(true, audio), local(), { out ->
                writePhoneArchive({ out }, {}, "android-fixture", true, ZoneId.of(zone), Instant.ofEpochMilli(time),
                    { sequenceOf(PhoneExportRow(JSONObject(record), false, false, false)) }, cloudSnapshot = true)
            }, {
                if (zone == "Asia/Taipei") listOf(PhoneClip(date) { speech.copyOf() }) else emptyList()
            }, {}, time, cleanupJournal = PhoneCleanupJournal({ pending }) { pending = it })
        }
        val first = backUp("Asia/Taipei", date)
        val kept = backUp("Asia/Tokyo", date + 1)
        assertNotEquals(first.id, kept.id)
        var late: (() -> Unit)? = null
        storage.beforeDelete = { name ->
            if ("-$kind-" in name) {
                val tag = checkNotNull(storage.read(name, 0, true)?.tag)
                late = {
                    if (storage.read(name, 0, true)?.tag == tag) storage.objects.remove(name)
                }
                throw CloudFailure(CloudIssue.OFFLINE)
            }
        }
        journaledBackup().use { client ->
            val plan = client.preview(1, local(), kept.time)
            failed(CloudIssue.PARTIAL) { client.cleanup(plan, local(), kept.time, persist = { pending = it }) {} }
            assertEquals(listOf(kept), client.points())
        }
        storage.beforeDelete = {}
        if (storage.version != null) {
            failed(CloudIssue.CHANGED) { backUp("Asia/Taipei", date + 2) }
            PhoneBackup(storage, key).use { reader ->
                assertEquals(listOf(kept), reader.points())
                assertTrue(reader.restoreText(temp.root, kept, other) { it.readBytes().isNotEmpty() })
            }
            return
        }
        val latest = backUp("Asia/Taipei", date + 2)
        checkNotNull(late).invoke()
        PhoneBackup(storage, key).use { reader ->
            assertEquals(listOf(latest, kept), reader.points())
            for (point in reader.points()) {
                val result = reader.restoreText(temp.root, point, other) { input ->
                    readCloudPhoneArchive({ input }, temp.root, publish = { it() }) {
                        assertEquals(JSONObject(record).getString("id"), it.record.getString("id"))
                        true
                    }
                }
                assertEquals(1, result.imported)
            }
            if (audio) {
                val output = ByteArrayOutputStream()
                reader.exportAudio(temp.root, latest, other) { output }
                ZipInputStream(output.toByteArray().inputStream()).use {
                    assertNotNull(it.nextEntry)
                    assertArrayEquals(speech, it.readBytes().drop(44).toByteArray())
                }
            }
        }
        journaledBackup().use { assertEquals(0L, it.preview(2, local(), latest.time, checkNotNull(pending)).reclaim) }
        val uploads = storage.puts.size
        val repeated = backUp("Asia/Taipei", date + 3)
        assertEquals(latest.id, repeated.id)
        assertEquals("Only the index needs an update", 1, storage.puts.size - uploads)
        assertTrue(receipts.isEmpty())
    }

    @Test fun failedObjectDeleteStopsAndLeavesTheLatestPointReadable() {
        var receipt: ByteArray? = null
        PhoneBackup(storage, key).use { client ->
            repeat(3) { save(client, date + it) }
            val latest = client.points().first()
            val preview = client.preview(1, local(), latest.time)
            storage.beforeDelete = { throw CloudFailure(CloudIssue.ACCESS) }
            failed(CloudIssue.PARTIAL) { client.cleanup(preview, local(), latest.time, persist = { receipt = it }) {} }
            assertTrue(storage.deletes.isEmpty())
            assertEquals(listOf(latest), client.points())
            assertArrayEquals(body, client.restoreText(temp.root, latest, local) { it.readBytes() })
        }
        storage.beforeDelete = {}
        PhoneBackup(storage, key).use { client ->
            val latest = client.points().first()
            val pending = checkNotNull(receipt)
            val bad = pending.clone().also { it[0] = it[0].inc() }
            failed(CloudIssue.INVALID) { client.preview(3, local(), latest.time, bad) }
            val retry = client.preview(3, local(), latest.time, pending)
            assertEquals(0, retry.remove)
            assertTrue(retry.reclaim > 0L)
            val writes = storage.puts.size
            client.cleanup(retry, local(), latest.time, pending) {}
            assertEquals(writes, storage.puts.size)
            assertEquals(0L, client.preview(3, local(), latest.time, pending).reclaim)
            assertArrayEquals(body, client.restoreText(temp.root, latest, local) { it.readBytes() })
        }
    }
}
