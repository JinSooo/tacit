package top.jinso.tacit.backup

import java.io.ByteArrayOutputStream
import java.util.zip.ZipInputStream
import kotlin.random.Random
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.core.Secrets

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
        var beforePut: (String) -> Unit = {}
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
                RemoteBytes(if (head) byteArrayOf() else it, if (tagged) sha256(it).hexText() else null, it.size.toLong())
            }
        }
        override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean) {
            beforePut(name)
            if (create) assertFalse(objects.containsKey(name))
            if (priorTag != null) assertEquals(priorTag, sha256(objects.getValue(name)).hexText())
            objects[name] = bytes
            puts += name
        }
    }
    private val storage = Store()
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
