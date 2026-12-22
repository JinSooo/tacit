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
        var beforePut: (String) -> Unit = {}
        var beforeRead: (String) -> Unit = {}
        override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
            beforeRead(name)
            return objects[name]?.let {
                cloudCheck(head || it.size <= limit)
                RemoteBytes(if (head) byteArrayOf() else it, sha256(it).hexText())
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
}
