package top.jinso.tacit.data

import android.content.Context
import android.content.ContextWrapper
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.*
import org.json.JSONObject
import org.json.JSONArray
import top.jinso.tacit.audio.AudioLedger
import top.jinso.tacit.audio.AudioProcessor
import top.jinso.tacit.audio.EncryptedAudioStore
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.SpeechEngine
import top.jinso.tacit.audio.TranscriptionSettings
import top.jinso.tacit.audio.VoiceSegment
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.LINE_CORRECTION_CONFLICT
import top.jinso.tacit.core.RejectedConversationLine
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.backup.*
import top.jinso.tacit.sync.applyUploadReceipt
import top.jinso.tacit.sync.uploadBatch
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.core.Draft
import top.jinso.tacit.sources.Sources
import net.zetetic.database.sqlcipher.SQLiteDatabase
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class VaultTest {
    private val base get()=InstrumentationRegistry.getInstrumentation().targetContext
    private val created=mutableListOf<Pair<String,MutableSet<String>>>()
    private fun isolated():Context {
        val unique="test-"+UUID.randomUUID()
        val names=mutableSetOf<String>().also { created+=unique to it }
        return object:ContextWrapper(base) {
            override fun getNoBackupFilesDir():File=File(base.noBackupFilesDir,unique).apply{mkdirs()}
            override fun getSharedPreferences(name:String,mode:Int)=base.getSharedPreferences("$unique-$name".also(names::add),mode)
        }
    }
    // Isolated stores must not pile up in the real app's data directory (110 were left on a test phone).
    @org.junit.After fun removeIsolatedStores() {
        for ((unique,names) in created) {
            File(base.noBackupFilesDir,unique).deleteRecursively()
            names.forEach(base::deleteSharedPreferences)
        }
        created.clear()
    }
    @Test fun rollbackJournalDeletionIsSyncedOnEveryOpen() {
        val context = isolated()
        val prefs = Preferences(context)
        repeat(2) {
            Vault(context, prefs).useVault { vault ->
                // PRAGMAs are connection-local. A separate connection would report its own default.
                // Find the connection by type so a field rename does not hide the check.
                val db = Vault::class.java.declaredFields.single { it.type == SQLiteDatabase::class.java }
                    .apply { isAccessible = true }.get(vault) as SQLiteDatabase
                db.rawQuery("PRAGMA journal_mode", emptyArray<String>()).use {
                    assertTrue(it.moveToFirst())
                    assertEquals("delete", it.getString(0).lowercase())
                }
                db.rawQuery("PRAGMA synchronous", emptyArray<String>()).use {
                    assertTrue(it.moveToFirst())
                    assertEquals(3, it.getInt(0))
                }
            }
        }
    }

    @Test fun aCommittedDeletionOutlivesFailedCompactionAndKeepsItsComputerRequest() {
        val context = isolated()
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        val computer = SyncDestination("fixture-desk", "fixture-phone")
        var afterCommit: () -> Unit = {}
        lateinit var root: String
        lateinit var edit: String
        Vault(context, prefs, onSendableChange = { afterCommit() }).useVault { vault ->
            root = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "纸灯", "我：把纸灯挂在门口。",
                sourceRef = "audio:paper-lamp", method = "asr")))
            assertEquals(DeletionImpact(emptySet(), null), vault.deletionImpact(setOf(root)))
            vault.pairSyncConnection(JSONObject().put("hub", computer.hub).put("device", computer.device))
            assertNull(vault.deletionImpact(setOf(root)).computer)
            assertEquals(listOf(root), vault.uploadBatch(computer).map { it.first })
            assertEquals(computer, vault.deletionImpact(setOf(root)).computer)
            vault.applyUploadReceipt(computer, listOf(root), JSONObject().put("accepted", 1)
                .put("duplicates", 0).put("rejected", JSONArray()))
            edit = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "修正", "我：把纸灯挂在窗边。",
                corrects = root, method = "manual")))
            assertEquals(DeletionImpact(setOf(edit), computer), vault.deletionImpact(setOf(root)))
            assertNull(vault.deletionImpact(setOf(edit)).computer)
            val db = Vault::class.java.declaredFields.single { it.type == SQLiteDatabase::class.java }
                .apply { isAccessible = true }.get(vault) as SQLiteDatabase
            val before = vault.changes.value
            var notified = false
            afterCommit = {
                notified = vault.get(root) == null && vault.changes.value == before + 1
                // Only the optional VACUUM will hit read-only storage. The deletion itself must commit.
                db.execSQL("PRAGMA query_only=ON")
            }
            var withdrawnBeforeCompaction = emptySet<String>()
            val review = ReviewedRecordDeletion(root, Sources.AUDIO, vault.deletionImpact(setOf(root)))
            assertEquals(2, vault.deleteAndNotify(review) { if (!notified) withdrawnBeforeCompaction = it })
            assertEquals(setOf(root, edit), withdrawnBeforeCompaction)
            assertTrue(notified)
            assertThrows(Exception::class.java) { db.execSQL("VACUUM") }
            db.execSQL("PRAGMA query_only=OFF")
            assertNull(vault.get(edit))
            assertEquals(listOf(root), vault.pendingDeletes(computer))
        }
        Vault(context, prefs).useVault { reopened ->
            assertNull(reopened.get(root))
            assertNull(reopened.get(edit))
            assertEquals(setOf(root, edit), reopened.deletedRecordIds(setOf(root, edit)))
            assertEquals(listOf(root), reopened.pendingDeletes(computer))
            assertEquals(root, reopened.pendingActivityAudio().single().id)
        }
    }

    @Test fun detailDeletionRechecksDeliveryAndEditsBeforeQueuingAnyAudio() {
        val context = isolated()
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        val target = SyncDestination("fixture-desk", "fixture-phone")
        Vault(context, prefs).useVault { vault ->
            vault.pairSyncConnection(JSONObject().put("hub", target.hub).put("device", target.device))
            val root = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "展台", "我：移到左边。",
                sourceRef = "audio:display", method = "asr")))
            fun review() = ReviewedRecordDeletion(root, Sources.AUDIO, vault.deletionImpact(setOf(root)))
            val local = review()
            assertNull(local.impact.computer)
            assertTrue(vault.uploadBatch(target).any { it.first == root })
            val sending = review()
            assertEquals(target, sending.impact.computer)
            var removed = emptySet<String>()
            fun commit(r: ReviewedRecordDeletion) = vault.deleteAndNotify(r) { removed = it }
            assertNull(commit(local))
            val edit = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "修正", "我：移到右边。",
                corrects = root, method = "manual")))
            assertNull(commit(sending))
            val accepted = review()
            assertNull(commit(accepted.copy(source = Sources.NOTE)))
            val db = Vault::class.java.declaredFields.single { it.type == SQLiteDatabase::class.java }
                .apply { isAccessible = true }.get(vault) as SQLiteDatabase
            db.execSQL("CREATE TEMP TRIGGER reject_delete AFTER INSERT ON pending_activity_audio BEGIN SELECT RAISE(ABORT, 'test'); END")
            assertThrows(Exception::class.java) { commit(accepted) }
            db.execSQL("DROP TRIGGER reject_delete")
            assertTrue(removed.isEmpty())
            assertTrue(vault.pendingDeletes(target).isEmpty())
            assertTrue(vault.pendingActivityAudio().isEmpty())
            assertNotNull(vault.get(root))
            assertNotNull(vault.get(edit))
            val audio = vault.localAudioDeletion(root)
            assertNotNull(audio.sourceRef)
            assertEquals(2, commit(accepted))
            assertEquals(setOf(root, edit), removed)
            assertEquals(listOf(audio), vault.pendingActivityAudio())
            assertNull(commit(accepted))
        }
    }

    @Test fun encryptedRoundTripRedactionDedupCorrectionAndTrueDelete() {
        val context=isolated();val prefs=Preferences(context);prefs.setEnabled(Sources.AUDIO,true)
        var vault=Vault(context,prefs)
        try {
            val secret="sk-"+"abcdefghijklmnop1234567890"
            val draft=Draft(Sources.AUDIO,"test-secret","内容 $secret",sourceRef="repeat")
            val id=vault.ingest(draft)!!
            assertEquals(id,vault.ingest(draft))
            assertEquals(id,vault.ingest(draft.copy(body="different retry text")))
            assertFalse(vault.get(id)!!.body.contains("different retry text"))
            assertEquals(1L,vault.count())
            assertEquals("redacted",vault.get(id)!!.sensitivity)
            assertFalse(vault.get(id)!!.body.contains(secret))
            val correction=vault.ingest(Draft("manual.correction","更正","用户更正",corrects=id,method="manual"))!!
            val second=vault.ingest(Draft("manual.correction","再更正","第二次更正",corrects=correction,method="manual"))!!
            vault.close();vault=Vault(context,prefs)
            assertEquals(3L,vault.count());assertNotNull(vault.get(second))
            val bytes=File(context.noBackupFilesDir,"history.db").readBytes().toString(Charsets.ISO_8859_1)
            assertFalse(bytes.startsWith("SQLite format 3"));assertFalse(bytes.contains("test-secret"));assertFalse(bytes.contains(secret))
            assertEquals(3,vault.delete(id));assertEquals(0L,vault.count())
            assertNull(vault.ingest(draft))
            vault.close();vault=Vault(context,prefs);assertEquals(0L,vault.count());assertNull(vault.ingest(draft))
        } finally {vault.close();context.noBackupFilesDir.deleteRecursively()}
    }

    @Test fun cloudTranscriptionKeyStaysInVaultAndCanBeCleared() {
        val context = isolated()
        val prefs = Preferences(context)
        val plain = context.getSharedPreferences(Preferences.FILE, Context.MODE_PRIVATE)
        val settings = TranscriptionSettings(cloud = true, provider = "dashscope",
            workspace = "ws-synthetic-42", key = "sk-synthetic-vault-only")
        Vault(context, prefs).useVault { vault ->
            assertFalse(vault.transcriptionSettings().cloud)
            val before = plain.all.toMap()
            vault.saveTranscriptionSettings(settings)
            assertEquals(before, plain.all)
            assertFalse(vault.recentOperationSnapshot(System.currentTimeMillis(), null).toString().contains(settings.key))
        }
        Vault(context, prefs).useVault { vault ->
            assertEquals(settings, vault.transcriptionSettings())
            val files = context.noBackupFilesDir.listFiles().orEmpty().filter { it.name.startsWith("history.db") }
            assertTrue(files.any { it.name == "history.db" })
            assertFalse(files.any { it.readBytes().toString(Charsets.ISO_8859_1).contains(settings.key) })
            vault.saveTranscriptionSettings(settings.copy(key = "sk-synthetic-replacement"))
            assertEquals("sk-synthetic-replacement", vault.transcriptionSettings().key)
            vault.saveTranscriptionSettings(settings.copy(key = ""))
        }
        Vault(context, prefs).useVault { vault ->
            assertTrue(vault.transcriptionSettings().cloud)
            assertTrue(vault.transcriptionSettings().key.isEmpty())
            assertNull(vault.transcriptionSettings().target())
        }
    }

    @Test fun optingOutAfterTheLastExportCheckCannotConfirmAnOutdatedBackup() {
        val context = isolated()
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        val profile = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "test",
            UUID.randomUUID().toString()), newPhoneBackupKey())
        Vault(context, prefs).useVault { vault ->
            val id = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "Paper", "Fold the wings.",
                start = 100000, sourceRef = "audio:paper", method = "asr")))
            val epoch = vault.backupEpoch()
            val snapshot = vault.phoneExportSnapshot(cloud = true)
            val success = profile.json().put("last", 100500L)
            vault.backupJournal.remember("receipt", byteArrayOf(3, 8))
            vault.verifyPhoneExport(snapshot)
            vault.excludeFromSummaries(listOf(id))
            assertEquals(epoch, vault.backupEpoch())
            assertThrows(PhoneArchiveChanged::class.java) { vault.completePhoneBackup(epoch, snapshot, success, "receipt") }
            assertNull(vault.backupProfile())
            assertArrayEquals(byteArrayOf(3, 8), vault.backupJournal.read("receipt"))
            assertTrue(vault.carriesSummaryExclusion(id))
        }
    }

    @Test fun aDeletionAfterPublicationCannotBeReportedAsBackupSuccess() {
        val context = isolated()
        val prefs = Preferences(context)
        val profile = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "test",
            UUID.randomUUID().toString()), newPhoneBackupKey())
        Vault(context, prefs).useVault { vault ->
            val id = checkNotNull(vault.ingest(Draft(Sources.NOTE, "Paper", "Fold the wings.", start = 100000)))
            val epoch = vault.backupEpoch()
            vault.saveBackupProfile(profile.json())
            val success = profile.json().put("last", 100500L)
            vault.backupJournal.remember("attempt", byteArrayOf(7, 8))
            assertEquals(1, vault.delete(id))
            val latest = vault.phoneExportSnapshot(cloud = true)
            assertThrows(PhoneArchiveChanged::class.java) { vault.completePhoneBackup(epoch, latest, success, "attempt") }
            assertArrayEquals(byteArrayOf(7, 8), vault.backupJournal.read("attempt"))
            assertEquals(0L, PhoneProfile.from(vault.backupProfile()!!).last)
            assertThrows(IllegalStateException::class.java) {
                vault.completePhoneBackup(vault.backupEpoch(), latest, success, "other")
            }
            assertEquals(0L, PhoneProfile.from(vault.backupProfile()!!).last)
            vault.completePhoneBackup(vault.backupEpoch(), latest, success, "attempt")
            assertNull(vault.backupJournal.read("attempt"))
            assertEquals(100500L, PhoneProfile.from(vault.backupProfile()!!).last)
        }
    }

    @Test fun firstReceiptAndAudioExportHoldCommitTogetherBeforeAnyDeletion() {
        val context = isolated()
        val prefs = Preferences(context)
        Vault(context, prefs).useVault { assertNull(it.pendingExplicitAudio()) }
        fun schema(sql: String) {
            val key = Keys(context).databaseKey(true)
            try {
                SQLiteDatabase.openOrCreateDatabase(File(context.noBackupFilesDir, "history.db"), key, null, null)
                    .use { it.execSQL(sql) }
            } finally { key.fill(0) }
        }
        // Force an interruption after both the receipt and the cutoff insert, while adding the last ref.
        schema("""CREATE TRIGGER fail_hold BEFORE INSERT ON pending_explicit_audio WHEN NEW.ref='birch'
            BEGIN SELECT RAISE(ABORT, 'interrupted hold'); END""")
        val refs = linkedSetOf("oak", "birch")
        Vault(context, prefs).useVault { vault ->
            assertThrows(android.database.sqlite.SQLiteException::class.java) {
                vault.receiveExplicitAudio("hub", 500, refs, 100)
            }
        }
        schema("DROP TRIGGER fail_hold")
        Vault(context, prefs).useVault { vault ->
            assertNull(vault.pendingExplicitAudio())
            assertEquals(200L, vault.receiveExplicitAudio("hub", 500, refs, 200)!!.before)
        }
        Vault(context, prefs).useVault { vault ->
            assertEquals(ExplicitAudioHold(200L, refs), vault.pendingExplicitAudio())
            assertEquals(200L, vault.receiveExplicitAudio("hub", 500, refs, 300)!!.before)
            // A full clear may finish after a second request for other material has arrived.
            val clearing = vault.pendingExplicitAudio()!!
            vault.receiveExplicitAudio("hub", 600, setOf("maple"), 400)
            vault.finishExplicitAudio(clearing.before, clearing.refs)
            assertEquals(ExplicitAudioHold(400L, setOf("maple")), vault.pendingExplicitAudio())
        }
    }

    @Test fun rawAudioRequestsSurviveReopeningWithoutRevokingTheExistingCloudHistory() {
        val context = isolated()
        val prefs = Preferences(context)
        val backup = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "test",
            UUID.randomUUID().toString()), newPhoneBackupKey())
        val prior = Vault(context, prefs).useVault { vault ->
            val epoch = vault.backupEpoch()
            val inFlight = vault.phoneExportSnapshot(cloud = true)
            vault.backupJournal.remember("receipt", byteArrayOf(3, 8))
            vault.receiveExplicitAudio("hub", 100L, setOf("amber", "oak"))
            val success = backup.json().put("last", 100500L)
            assertThrows(PhoneArchiveChanged::class.java) { vault.completePhoneBackup(epoch, inFlight, success, "receipt") }
            assertNull(vault.backupProfile())
            assertArrayEquals(byteArrayOf(3, 8), vault.backupJournal.read("receipt"))
            assertEquals(epoch, vault.backupEpoch())
            vault.receiveExplicitAudio("hub", 200L, setOf("birch", "oak"))
            vault.receiveExplicitAudio("hub", 100L, setOf("amber"))
            vault.finishExplicitAudio(100L, setOf("amber"))
            epoch
        }
        Vault(context, prefs).useVault { vault ->
            assertEquals(prior, vault.backupEpoch())
            assertEquals(ExplicitAudioHold(200L, setOf("oak", "birch")), vault.pendingExplicitAudio())
            vault.finishExplicitAudio(null, setOf("birch", "oak"))
            assertEquals(ExplicitAudioHold(200L, emptySet()), vault.pendingExplicitAudio())
            vault.finishExplicitAudio(200L, emptySet())
            assertNull(vault.pendingExplicitAudio())
            assertEquals(prior, vault.backupEpoch())
        }
    }

    @Test fun cloudBackupRecoversIsolatedPhoneRecordsAndKeystoreAudio() {
        val from = isolated()
        val to = isolated()
        val prefs = Preferences(from).apply { setEnabled(Sources.AUDIO, true) }
        val key = newPhoneBackupKey()
        val objects = mutableMapOf<String, ByteArray>()
        val storage = object : PhoneStorage {
            override fun delete(name: String, tag: String, version: String?) = error("Backup and restore never delete objects")
            override fun read(name: String, limit: Int, head: Boolean) = objects[name]?.let { RemoteBytes(it) }
            override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) { objects[name] = bytes }
        }
        val now = System.currentTimeMillis()
        val samples = ShortArray(16000) { (it % 997 - 498).toShort() }
        val audio = EncryptedAudioStore(from)
        val clip = audio.add(samples, now)
        val profile = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", UUID.randomUUID().toString()),
            key, PhoneScope(privateText = false, audio = true))
        val saved = Vault(from, prefs).useVault { vault ->
            vault.saveBackupProfile(profile.json())
            val root = vault.ingest(Draft(Sources.AUDIO, "Fictional cloud sample", "A paper bird", start = now,
                sourceRef = "paper-bird", method = "asr"))!!
            vault.ingest(Draft(Sources.NOTE, "Private", "Hidden note", start = now, private = true))
            val snap = vault.phoneExportSnapshot()
            val point = PhoneBackup(storage, key).use { backup ->
                backup.save(profile.scope, vault.backupEpoch(), archive = { output ->
                    writePhoneArchive({ output }, {}, prefs.device, false, java.time.ZoneOffset.UTC, java.time.Instant.now(),
                        { byDay -> vault.phoneExportRows(snap, byDay) })
                }, recordings = { listOf(PhoneClip(now) { audio.backupPcm(clip, samples.size) }) },
                    verify = { vault.verifyPhoneExport(snap) })
            }
            root to point
        }
        Vault(from, prefs).useVault { vault ->
            assertTrue(PhoneProfile.from(vault.backupProfile()!!).key == key)
            assertTrue(PhoneBackup(storage, key).use { it.points().single() } == saved.second)
        }
        Vault(to, Preferences(to)).useVault { vault ->
            PhoneBackup(storage, key).use { backup ->
                fun restore() = backup.restoreText(to.noBackupFilesDir, saved.second, vault::backupEpoch) { input ->
                    readCloudPhoneArchive({ input }, to.noBackupFilesDir, publish = vault::restoreCloudRecords, insert = vault.cloudRecordRestorer())
                }
                val rejected = runCatching {
                    backup.restoreText(to.noBackupFilesDir, saved.second, vault::backupEpoch) { input ->
                        val insert = vault.cloudRecordRestorer()
                        readCloudPhoneArchive({ input }, to.noBackupFilesDir, publish = vault::restoreCloudRecords) {
                            insert(it)
                            error("Simulated failure during import")
                        }
                    }
                }
                assertTrue(rejected.isFailure)
                assertNull(vault.get(saved.first))
                assertEquals(PhoneImportResult(1, 0), restore())
                assertEquals("A paper bird", vault.get(saved.first)!!.body)
                assertNull(vault.backupProfile())
                assertEquals(PhoneImportResult(0, 1), restore())
                val zip = java.io.ByteArrayOutputStream()
                backup.exportAudio(to.noBackupFilesDir, saved.second, vault::backupEpoch) { zip }
                java.util.zip.ZipInputStream(zip.toByteArray().inputStream()).use {
                    assertTrue(it.nextEntry.name.endsWith(".wav"))
                    val data = it.readBytes()
                    val pcm = java.nio.ByteBuffer.wrap(data, 44, data.size - 44).order(java.nio.ByteOrder.LITTLE_ENDIAN)
                    assertArrayEquals(samples, ShortArray(samples.size) { pcm.short })
                }
                vault.delete(saved.first)
                assertEquals(PhoneImportResult(0, 1), restore())
                assertNull(vault.get(saved.first))
            }
        }
    }

    @Test fun cloudRestoreKeepsWithdrawnTranscriptsAndConflictedDraftsAcrossPhones() {
        val from = isolated()
        val to = isolated()
        val third = isolated()
        val origin = SyncDestination("fixture-old-hub", "fixture-old-device")
        val target = SyncDestination("fixture-new-hub", "fixture-new-device")
        fun pairing(destination: SyncDestination) = JSONObject()
            .put("hub", destination.hub).put("device", destination.device).put("role", "view")
        val initial = "[10:00:00] 我：Fold a paper tree.\n[10:00:01] 对方 1：Use blue paper."
        val prefs = Preferences(from).apply { setEnabled(Sources.AUDIO, true) }
        val newPrefs = Preferences(to)
        val key = newPhoneBackupKey()
        val objects = mutableMapOf<String, ByteArray>()
        val storage = object : PhoneStorage {
            override fun delete(name: String, tag: String, version: String?) = error("Unexpected object deletion")
            override fun read(name: String, limit: Int, head: Boolean) = objects[name]?.let { RemoteBytes(it) }
            override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) { objects[name] = bytes }
        }
        fun save(vault: Vault, device: String, secret: String): PhonePoint =
            PhoneBackup(storage, secret).use { backup ->
                val snapshot = vault.phoneExportSnapshot(cloud = true)
                backup.save(PhoneScope.All, vault.backupEpoch(), archive = { output ->
                    writePhoneArchive({ output }, {}, device, true, java.time.ZoneOffset.UTC, java.time.Instant.now(),
                        rows = { byDay -> vault.phoneExportRows(snapshot, byDay) }, cloudSnapshot = true)
                }, recordings = { emptyList() }, verify = { vault.verifyPhoneExport(snapshot) })
            }
        fun restore(vault: Vault, context: Context, secret: String, point: PhonePoint, rollback: Boolean = false): PhoneImportResult =
            PhoneBackup(storage, secret).use { backup ->
                backup.restoreText(context.noBackupFilesDir, point, vault::backupEpoch) { input ->
                    val insert = vault.cloudRecordRestorer()
                    readCloudPhoneArchive({ input }, context.noBackupFilesDir, publish = { apply ->
                        vault.restoreCloudRecords {
                            apply().also { if (rollback) error("Simulated failure after inserting all states") }
                        }
                    }, insert = insert)
                }
            }

        lateinit var earlier: PhonePoint
        val ids = Vault(from, prefs).useVault { vault ->
            vault.pairSyncConnection(pairing(origin))
            fun recording(ref: String, private: Boolean = false) = vault.ingest(Draft(Sources.AUDIO, "Paper garden", initial,
                sourceRef = ref, method = "asr", private = private))!!
            val root = recording("paper-trees")
            val ordinary = recording("paper-flowers")
            val private = recording("unshared-paper-garden", private = true)
            val privateTree = recording("private-edit")
            vault.ingest(Draft(Sources.CORRECTION, "Paper tree", "Only in the private edition.",
                method = "manual", corrects = privateTree, private = true))!!
            val accepted = vault.correctConversationLine(ordinary, TranscriptLineCorrection(ordinary, 0, "Fold a paper tree."),
                "Fold a paper flower.")
            val computerVersion = Ids.next()
            val received = JSONObject(vault.wire(accepted)!!).put("id", computerVersion)
                .put("device", "fixture-computer").put("corrects", root).put("body", initial.replace("blue", "green"))
                .apply { remove("context") }
            vault.applyChanges(origin, listOf(RecordChange.Correction(received)))
            val draft = vault.correctConversationLine(root, TranscriptLineCorrection(computerVersion, 0, "Fold a paper tree."),
                "Fold a paper bird.")
            val waiting = vault.uploadBatch(origin).map { it.first }
            val dependent = vault.correctConversationLine(root, TranscriptLineCorrection(draft, 1, "Use green paper."),
                "Use red paper.")
            earlier = save(vault, prefs.device, key)
            val before = vault.phoneExportSnapshot(cloud = true)
            vault.applyReceipt(origin, waiting, mapOf(waiting.indexOf(draft) to LINE_CORRECTION_CONFLICT),
                conflicts = mapOf(waiting.indexOf(draft) to TranscriptLineConflict(Ids.next(), "Fictional computer text")))
            assertThrows(PhoneArchiveChanged::class.java) { vault.verifyPhoneExport(before) }
            val beforeExclusion = vault.phoneExportSnapshot(cloud = true)
            vault.excludeFromSummaries(listOf(root))
            assertThrows(PhoneArchiveChanged::class.java) { vault.verifyPhoneExport(beforeExclusion) }
            assertEquals(computerVersion, vault.latestCorrection(root)?.id)
            listOf(root, ordinary, private, draft, dependent, accepted)
        }
        val (root, ordinary, privateId, draft, dependent) = ids
        val accepted = ids.last()
        val point = Vault(from, prefs).useVault { save(it, prefs.device, key) }
        fun assertRestored(vault: Vault) {
            assertEquals(initial, vault.get(root)?.body)
            assertEquals("private", vault.get(privateId)?.sensitivity)
            assertNull(vault.uploadableWire(privateId))
            assertEquals(setOf(root), vault.summaryExclusions(ids))
            assertNull(vault.latestCorrection(root))
            assertNull(vault.localConversationRecords().single { it.first.id == root }.second)
            assertEquals(accepted, vault.latestCorrection(ordinary)?.id)
            assertEquals(setOf(draft, dependent), vault.corrections(root, includeConflicted = true).map { it.id }.toSet())
            assertEquals(mapOf(0 to RejectedConversationLine("Fold a paper bird.", null),
                1 to RejectedConversationLine("Use red paper.", null)), vault.conflictedConversationLines(root))
            assertNull(vault.backupProfile())
        }
        Vault(to, newPrefs).useVault { vault ->
            assertThrows(IllegalStateException::class.java) { restore(vault, to, key, point, rollback = true) }
            assertEquals(0L, vault.count())
            assertTrue(vault.summaryExclusions(ids).isEmpty())
            assertEquals(PhoneImportResult(8, 0), restore(vault, to, key, point))
            assertNull(vault.syncConnection())
            assertRestored(vault)
            assertEquals(PhoneImportResult(0, 8), restore(vault, to, key, point))
        }
        val existing = isolated()
        Vault(existing, Preferences(existing)).useVault { vault ->
            assertEquals(PhoneImportResult(8, 0), restore(vault, existing, key, earlier))
            assertEquals(dependent, vault.latestCorrection(root)?.id)
            assertFalse(vault.carriesSummaryExclusion(root))
            assertThrows(IllegalStateException::class.java) { restore(vault, existing, key, point, rollback = true) }
            assertEquals(dependent, vault.latestCorrection(root)?.id)
            assertFalse(vault.carriesSummaryExclusion(root))
            // A different edit with colliding text and ID must not invalidate this phone's edit.
            val otherEdit = JSONObject(vault.wire(draft)!!).apply { remove("context") }
            vault.restoreCloudRecords {
                assertFalse(vault.cloudRecordRestorer()(PhoneArchiveRecord(otherEdit, PhoneArchiveState.CORRECTION_CONFLICT)))
                PhoneImportResult(0, 1)
            }
            assertEquals(dependent, vault.latestCorrection(root)?.id)
            vault.pairSyncConnection(pairing(target))
            assertFalse(vault.uploadBatch(target).toMap().getValue(root).has("distill_excluded"))
            vault.applyReceipt(target, listOf(root), emptyMap())
            assertFalse(root in vault.uploadBatch(target).toMap())
            val changes = vault.changes.value
            assertEquals(PhoneImportResult(0, 8), restore(vault, existing, key, point))
            assertRestored(vault)
            assertTrue(vault.changes.value > changes)
            assertEquals(PhoneImportResult(0, 8), restore(vault, existing, key, earlier))
            assertRestored(vault)
            val batch = vault.uploadBatch(target).toMap()
            assertEquals(setOf(root, ordinary, accepted), batch.keys)
            assertTrue(batch.getValue(root).getBoolean("distill_excluded"))
        }
        val nextKey = newPhoneBackupKey()
        val second = Vault(to, newPrefs).useVault { vault ->
            assertRestored(vault)
            vault.pairSyncConnection(pairing(target))
            val pending = vault.uploadBatch(target).toMap()
            assertEquals(setOf(root, ordinary, accepted), pending.keys)
            assertTrue(pending.getValue(root).getBoolean("distill_excluded"))
            assertFalse(pending.getValue(ordinary).has("distill_excluded"))
            assertTrue(setOf(draft, dependent).none { vault.canRetryUpload(target, it) })
            save(vault, newPrefs.device, nextKey)
        }
        Vault(third, Preferences(third)).useVault { vault ->
            vault.pairSyncConnection(pairing(target))
            assertEquals(PhoneImportResult(8, 0), restore(vault, third, nextKey, second))
            assertRestored(vault)
            assertEquals(setOf(root, ordinary, accepted), vault.uploadBatch(target).map { it.first }.toSet())
            val reviewed = vault.correctConversationLine(root, TranscriptLineCorrection(root, 0, "Fold a paper tree."),
                "Fold a reviewed paper bird.")
            assertEquals(reviewed, vault.latestCorrection(root)?.id)
            assertEquals(4, vault.delete(root))
            assertEquals(PhoneImportResult(0, 8), restore(vault, third, nextKey, second))
            assertNull(vault.get(root))
            assertTrue(vault.summaryExclusions(ids).isEmpty())
        }
    }

    @Test fun phoneArchiveRestoresLocalRecordsThroughTheVaultAndQueuesTheirSync() {
        val from = isolated()
        val to = isolated()
        val sourcePrefs = Preferences(from).apply { setEnabled(Sources.AUDIO, true) }
        val targetPrefs = Preferences(to)
        val time = 1_797_000_000_000L
        val archive = File(from.noBackupFilesDir, "fixture-export.zip")
        val device = "fixture-pairing"
        val pairing = JSONObject().put("hub", "fixture-hub").put("device", device).put("role", "view")
        val (root, correction) = Vault(from, sourcePrefs).useVault { vault ->
            val root = vault.ingest(Draft(Sources.AUDIO, "Paper garden", "Fold three leaves.",
                start = time, sourceRef = "paper-garden", method = "asr"))!!
            val correction = vault.ingest(Draft(Sources.CORRECTION, "Change the count", "Fold four leaves.",
                start = time + 1_000, corrects = root, method = "manual"))!!
            val gone = vault.ingest(Draft(Sources.NOTE, "Removed", "Discarded leaf.", start = time))!!
            vault.delete(gone)
            vault.ingest(Draft(Sources.NOTE, "Private", "A hidden paper garden.", start = time, private = true))
            vault.pairSyncConnection(pairing)
            val remote = JSONObject(vault.wire(correction)!!).put("id", Ids.next()).put("device", "fixture-mac")
                .put("body", "A correction received from a Mac.")
            vault.applyChanges(SyncDestination("fixture-hub", device), listOf(RecordChange.Correction(remote)))
            val snapshot = vault.phoneExportSnapshot()
            writePhoneArchive(archive::outputStream, { archive.delete() }, sourcePrefs.device, false,
                java.time.ZoneOffset.UTC, java.time.Instant.ofEpochMilli(time),
                rows = { byDay -> vault.phoneExportRows(snapshot, byDay) },
                verify = { vault.verifyPhoneExport(snapshot) })
            root to correction
        }

        Vault(to, targetPrefs).useVault { vault ->
            vault.pairSyncConnection(pairing)
            fun restore() = readPhoneArchive(archive::inputStream, to.noBackupFilesDir, insert = vault::restorePhoneRecord)
            assertEquals(PhoneImportResult(2, 0), restore())
            assertEquals("Fold three leaves.", vault.get(root)?.body)
            assertEquals("Fold four leaves.", vault.corrections(root).single().body)
            assertEquals(correction, vault.corrections(root).single().id)
            assertEquals(setOf(root, correction), vault.uploadBatch(SyncDestination("fixture-hub", device)).map { it.first }.toSet())
            assertEquals(PhoneImportResult(0, 2), restore())
            assertEquals(2, vault.delete(root))
            assertEquals(PhoneImportResult(0, 2), restore())
            assertEquals(0L, vault.count())
        }
    }

    @Test fun addsWeChatColumnsToEncryptedLegacyDatabaseWithoutRewritingRecords() {
        val context = isolated()
        val prefs = Preferences(context)
        val file = File(context.noBackupFilesDir, "history.db")
        val previousId = "01H00000000000000000000000"
        val previousWire = """{"body":"旧库样本"}"""
        System.loadLibrary("sqlcipher")
        val key = Keys(context).databaseKey(false)
        val database = try { SQLiteDatabase.openOrCreateDatabase(file, key, null, null) }
            finally { key.fill(0) }
        database.use { legacy ->
            legacy.execSQL("""CREATE TABLE records(id TEXT PRIMARY KEY, source TEXT NOT NULL, ref TEXT,
                title TEXT NOT NULL, body TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER, app TEXT,
                sensitivity TEXT NOT NULL, corrects TEXT, redactions INTEGER NOT NULL, wire TEXT NOT NULL, UNIQUE(source,ref))""")
            legacy.execSQL("""INSERT INTO records(id,source,title,body,start,sensitivity,redactions,wire)
                VALUES(?,?,?,?,0,'normal',0,?)""", arrayOf(previousId, "manual.note", "样本标题", "旧库样本", previousWire))
        }
        val connection = JSONObject().put("hub", "fixture-hub").put("device", "fixture-android").put("role", "view")
        val secret = "sk-" + "example0000000000000000000"
        val transcript = "·样本甲\n2026年2月3日 01:02\n文字 $secret\n"
        val zone = java.time.ZoneId.of("Asia/Shanghai")
        fun batch(text: String) = top.jinso.tacit.wechat.WeChatBatch(top.jinso.tacit.wechat.parseWeChatTranscript(text, zone)!!)
        val recordId = Vault(context, prefs).useVault { vault ->
            assertEquals(previousWire, vault.wire(previousId))
            assertEquals("旧库样本", vault.get(previousId)?.body)
            assertNull(vault.get(previousId)?.chat)
            assertEquals(emptyMap<String, Any>(), vault.get(previousId)?.extra)
            assertNull(vault.weChatUploadDestination())
            vault.pairSyncConnection(connection)
            val destination = checkNotNull(vault.weChatUploadDestination())
            assertEquals(WeChatImportCounts(1, 0, 0), vault.importWeChat(destination, batch(transcript),
                top.jinso.tacit.wechat.WeChatOwnerChoice(null), "样本甲"))
            vault.list(source = Sources.WECHAT).single().id
        }
        Vault(context, prefs).useVault { vault ->
            assertEquals(previousWire, vault.wire(previousId))
            val imported = checkNotNull(vault.get(recordId))
            assertEquals("样本甲", imported.chat)
            assertEquals(mapOf("sender" to "样本甲", "from_me" to 0, "group" to 0, "import" to "forward"), imported.extra)
            assertEquals("文字 [已脱敏]", imported.body)
            assertEquals("redacted", imported.sensitivity)
            assertFalse(vault.wire(recordId)!!.contains(secret))
            assertFalse(vault.weChatMemory().asksWho(listOf("样本甲")))
            val destination = checkNotNull(vault.weChatUploadDestination())
            assertEquals(1, vault.delete(recordId))
            assertEquals(WeChatImportCounts(0, 0, 1), vault.importWeChat(destination, batch(transcript), null, "另一个名字"))
            val editedBatch = batch(transcript + "\n·样本甲\n2026年2月3日 01:03\n样本补充\n")
            assertEquals(WeChatImportCounts(1, 0, 1), vault.importWeChat(destination, editedBatch, null, "样本甲"))
            assertEquals("样本补充", vault.list(source = Sources.WECHAT).single().body)
        }
    }

    private inline fun <T> Vault.useVault(block: (Vault) -> T): T =
        try { block(this) } finally { close() }

    @Test fun captureObservationsAndDedupSurviveRestartButStayWithTheirPairing() {
        val context = isolated()
        val prefs = Preferences(context)
        var vault = Vault(context, prefs)
        val at = System.currentTimeMillis()
        val first = SyncDestination("synthetic hub", "first paired device")
        val next = SyncDestination(first.hub, "second paired device")
        fun pair(destination: SyncDestination) =
            vault.pairSyncConnection(JSONObject().put("hub", destination.hub).put("device", destination.device))
        try {
            assertNull(vault.operationDestination())
            assertNull(vault.withOperationJournal { captureState(CaptureState.DISABLED, at) })
            pair(first)
            assertEquals(first, vault.operationDestination())
            assertEquals(true, vault.withOperationJournal(first) { captureState(CaptureState.DISABLED, at) })
            val batch = vault.withOperationJournal(first) { batch() }!!
            vault.close()
            vault = Vault(context, prefs)
            assertEquals(first, vault.operationDestination())
            assertEquals(batch.body().toString(), vault.withOperationJournal(first) { batch()?.body()?.toString() })
            vault.withOperationJournal(first) { acknowledge(batch, 1, 0) }
            assertEquals(false, vault.withOperationJournal(first) { captureState(CaptureState.DISABLED, at + 1) })
            vault.withOperationJournal(first) { captureState(CaptureState.ENABLED, at + 2) }
            vault.saveSyncConnection(null)
            assertNull(vault.operationDestination())
            pair(next)
            assertEquals(next, vault.operationDestination())
            assertNull(vault.withOperationJournal(first) { captureState(CaptureState.DISABLED, at + 3) })
            assertNull(vault.withOperationJournal(next) { batch() })
            assertEquals(true, vault.withOperationJournal(next) { captureState(CaptureState.DISABLED, at + 4) })
            assertEquals(1, vault.withOperationJournal(next) { batch() }!!.events.size)
        } finally { vault.close() }
    }

    @Test fun offlineAudioAndUploadEvidenceSurviveEncryptedVaultRestartAndStayWithTheirPairing() {
        val context = isolated()
        val prefs = Preferences(context)
        prefs.setEnabled(Sources.AUDIO, true)
        var vault = Vault(context, prefs)
        val target = SyncDestination("synthetic first hub", "first paired device")
        val next = SyncDestination("synthetic next hub", "next paired device")
        fun pair(destination: SyncDestination) =
            vault.pairSyncConnection(JSONObject().put("hub", destination.hub).put("device", destination.device))
        fun observe(block: OperationJournal.() -> Unit) {
            assertNotNull(vault.withOperationJournal(target, block))
        }
        try {
            pair(target)
            var store = EncryptedAudioStore(context)
            val clipId = store.add(ShortArray(SAMPLE_RATE) { 2 }, System.currentTimeMillis() - 2000, operationScope(target))
            val speech = object : SpeechEngine {
                override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
                override fun transcribe(samples: FloatArray) = "synthetic recording transcript"
            }
            fun process() = AudioProcessor(store, Any(), speech, journal = ::observe).drain({ true }) {
                vault.ingest(Draft(Sources.AUDIO, "synthetic title", it.body, it.start, it.end,
                    sourceRef = "audio:${it.clipId}", method = "asr"), it.offset)
            }
            process()
            val ledger = AudioLedger(store)
            ledger.confirmConversation(ledger.listConversations().single().id, setOf(clipId))
            process()
            val record = vault.uploadBatch(target).single().first
            val sending = vault.withOperationJournal(target) { uploadAttempts(listOf(record)).getValue(record) }!!
            val key = sending.getString("trace_key")
            vault.close()
            vault = Vault(context, prefs)
            store = EncryptedAudioStore(context)
            process()
            assertEquals(record, vault.uploadBatch(target).single().first)
            val retry = vault.withOperationJournal(target) { uploadAttempts(listOf(record)).getValue(record) }!!
            assertEquals(key, retry.getString("trace_key"))
            assertEquals(sending.getInt("seq") + 1, retry.getInt("seq"))
            val receipt = JSONObject().put("accepted", 0).put("duplicates", 1).put("rejected", JSONArray())
            vault.applyUploadReceipt(target, listOf(record), receipt)
            vault.applyUploadReceipt(target, listOf(record), receipt)
            assertTrue(vault.uploadBatch(target).isEmpty())

            observe {
                val batch = batch()!!
                assertEquals(setOf("audio.transcribe", "sync.upload"), batch.events
                    .filter { it.getString("phase") == "result" }.map { it.getString("operation") }.toSet())
                assertEquals(2, batch.events.count { it.getString("phase") == "result" })
                for (value in listOf(clipId, record, "synthetic recording transcript", "synthetic title", target.hub)) {
                    assertFalse(batch.body().toString().contains(value))
                }
            }
            val database = File(context.noBackupFilesDir, "history.db").readBytes().toString(Charsets.ISO_8859_1)
            assertFalse(database.contains(key))
            vault.saveSyncConnection(null)
            pair(next)
            assertNull(vault.withOperationJournal(target) { batch() })
            assertEquals(true, vault.withOperationJournal(next) { batch() == null })
        } finally {
            vault.close()
        }
    }
    // 手机只录音（0.4.2）：旧版本的聊天通知、应用使用即使开关还开着，也不能再写进新记录。
    @Test fun onlyEnabledRecordingAndManualRecordsPersist() {
        val context=isolated();val prefs=Preferences(context);val vault=Vault(context,prefs)
        try {
            val audio=Draft(Sources.AUDIO,"title","body")
            assertNull(vault.ingest(audio));prefs.setEnabled(Sources.AUDIO,true);assertNotNull(vault.ingest(audio))
            for (legacy in listOf(Sources.NOTIFICATION, Sources.USAGE)) {
                prefs.setEnabled(legacy,true)
                assertNull(vault.ingest(Draft(legacy,"旧来源","不再采集",app="test.app")))
            }
            assertNotNull(vault.ingest(Draft("manual.note","手动","手动记录",method="manual")))
            assertEquals(2L,vault.count())
        } finally {vault.close();context.noBackupFilesDir.deleteRecursively()}
    }
    @Test fun missingWrappedKeyDoesNotReplaceExistingDatabase() {
        val context=isolated();val prefs=Preferences(context);val vault=Vault(context,prefs)
        vault.ingest(Draft("manual.note","keep","preserve this data",method="manual"));vault.close()
        val file=File(context.noBackupFilesDir,"history.db");val original=file.readBytes()
        File(context.noBackupFilesDir,"vault.key").delete()
        try {Vault(context,prefs);fail("Must fail closed")}catch(_:IllegalStateException){}
        assertArrayEquals(original,file.readBytes());assertFalse(File(context.noBackupFilesDir,"vault.key").exists())
        context.noBackupFilesDir.deleteRecursively()
    }
    @Test fun corruptedDatabaseIsPreservedInsteadOfAutomaticallyDeleted() {
        val context=isolated();val prefs=Preferences(context);val vault=Vault(context,prefs)
        vault.ingest(Draft("manual.note","keep","do not replace",method="manual"));vault.close()
        val file=File(context.noBackupFilesDir,"history.db")
        val damaged=file.readBytes().also{bytes->for(i in 0 until minOf(64,bytes.size))bytes[i]=0}
        file.writeBytes(damaged)
        try {Vault(context,prefs);fail("Must reject corrupted ciphertext")}catch(_:android.database.sqlite.SQLiteException){}
        assertTrue(file.exists());assertArrayEquals(damaged,file.readBytes())
        context.noBackupFilesDir.deleteRecursively()
    }

    @Test fun keyAtomicBackupIsRecoveredWithoutReplacingTheDatabase() {
        val context=isolated();val prefs=Preferences(context);var vault=Vault(context,prefs)
        try {
            val id=vault.ingest(Draft("manual.note","keep","key backup recovery",method="manual"))!!
            vault.close()
            val key=File(context.noBackupFilesDir,"vault.key")
            assertTrue(key.renameTo(File(key.path+".bak")))
            vault=Vault(context,prefs)
            assertEquals("key backup recovery",vault.get(id)!!.body)
            assertTrue(key.exists())
        } finally {vault.close();context.noBackupFilesDir.deleteRecursively()}
    }
    // Regression: SQLCipher rejects null bind values, so the known-names lookup once aborted every phone summary in
    // the round. JVM tests do not load SQLCipher; this runs the real query on the encrypted store, paired or not.
    @Test fun unpairedKnownNameTimesRunOnTheEncryptedStore() {
        val context=isolated();val prefs=Preferences(context);prefs.setEnabled(Sources.AUDIO,true);val vault=Vault(context,prefs)
        try {
            val kept=vault.ingest(Draft(Sources.AUDIO,"synthetic","对方：样品清单已经核对",start=1_000,sourceRef="kept",method="asr"))!!
            val hidden=vault.ingest(Draft(Sources.AUDIO,"synthetic","对方：私密内容",start=2_000,sourceRef="hidden",method="asr",private=true))!!
            val excluded=vault.ingest(Draft(Sources.AUDIO,"synthetic","对方：不进总结",start=3_000,sourceRef="excluded",method="asr"))!!
            vault.excludeFromSummaries(listOf(excluded))
            assertEquals(mapOf(kept to 1_000L),vault.localSummaryTermTimes(setOf(kept,hidden,excluded,"missing")))
            // A pairing no longer hides the phone's own names.
            vault.pairSyncConnection(JSONObject().put("hub","fixture-hub").put("device","android-aaaaaaaa"))
            assertEquals(mapOf(kept to 1_000L),vault.localSummaryTermTimes(setOf(kept,hidden,excluded,"missing")))
        } finally {vault.close()}
    }

    @Test fun sourceDateFiltersAndCorrectionNavigationAreBounded() {
        val context=isolated();val prefs=Preferences(context);val vault=Vault(context,prefs)
        try {
            val original=vault.ingest(Draft("manual.note","early","one",start=1000,method="manual"))!!
            val fix=vault.ingest(Draft("manual.correction","fix","two",start=2000,method="manual",corrects=original))!!
            val latest=vault.ingest(Draft("manual.correction","latest","three",start=3000,method="manual",corrects=fix))!!
            assertEquals(listOf(fix),vault.list(from=2000,until=3000).map{it.id})
            assertTrue(vault.list(source="android.audio").isEmpty())
            assertEquals(listOf(fix,latest),vault.corrections(original).map{it.id})
            assertEquals(listOf("manual.correction", "manual.note"),vault.sources())
        } finally {vault.close();context.noBackupFilesDir.deleteRecursively()}
    }

    @Test fun legacyRecordsRemainLocalAndTheirCorrectionsCannotEnterSync() {
        val context = isolated()
        val prefs = Preferences(context)
        prefs.setEnabled(Sources.AUDIO, true)
        try {
            val (oldChat, oldAudio, removed) = Vault(context, prefs).let { vault ->
                try {
                    Triple(
                        vault.ingest(Draft(Sources.AUDIO, "旧通知", "旧正文", sourceRef = "old-chat"))!!,
                        vault.ingest(Draft(Sources.AUDIO, "旧录音", "旧转写"))!!,
                        vault.ingest(Draft(Sources.NOTE, "旧屏幕记录", "仅本地"))!!,
                    )
                } finally { vault.close() }
            }
            val file = File(context.noBackupFilesDir, "history.db")
            val key = Keys(context).databaseKey(true)
            try {
                SQLiteDatabase.openOrCreateDatabase(file, key, null, null).use { db ->
                    db.execSQL("ALTER TABLE records DROP COLUMN capture_scope")
                    db.execSQL("UPDATE records SET source = 'android.screen' WHERE id = ?", arrayOf(removed))
                    db.execSQL("UPDATE records SET source = '${Sources.NOTIFICATION}' WHERE id = ?", arrayOf(oldChat))
                }
            } finally { key.fill(0) }
            val vault = Vault(context, prefs)
            try {
                for (id in listOf(oldChat, oldAudio, removed)) {
                    assertNotNull(vault.get(id))
                    assertNotNull(vault.wire(id))
                    assertNull(vault.uploadableWire(id))
                    val correction = vault.ingest(Draft(Sources.CORRECTION, "修正", "保留", corrects = id))!!
                    assertNull(vault.uploadableWire(correction))
                    assertEquals(2, vault.delete(id))
                }
                prefs.setEnabled("android.screen", true)
                assertNull(vault.ingest(Draft("android.screen", "旧来源", "不可继续采集")))
                val current = vault.ingest(Draft(Sources.AUDIO, "一场对话", "我：新录音", sourceRef = "new-audio"))!!
                val correction = vault.ingest(Draft(Sources.CORRECTION, "修正", "更新", corrects = current))!!
                assertEquals(vault.wire(current), vault.uploadableWire(current))
                assertEquals(vault.wire(correction), vault.uploadableWire(correction))
            } finally { vault.close() }
        } finally { context.noBackupFilesDir.deleteRecursively() }
    }

    @Test fun syncStateSurvivesReopenAndRemoteChangesAreIdempotent() {
        val context = isolated()
        val prefs = Preferences(context)
        val target = SyncDestination("fixture-hub", "android-aebagbaf")
        val draft = Draft(Sources.NOTE, "补写", "用于同步测试", sourceRef = "synthetic-ref", method = "manual")
        val (original, rejected, deleted) = Vault(context, prefs).let { vault ->
            try {
                val original = vault.ingest(draft)!!
                val rejected = vault.ingest(draft.copy(sourceRef = null))!!
                val deleted = vault.ingest(draft.copy(sourceRef = null))!!
                vault.pairSyncConnection(JSONObject().put("hub", target.hub).put("device", target.device))
                val batch = vault.uploadBatch(target)
                assertEquals(listOf(original, rejected, deleted), batch.map { it.first })
                assertEquals(listOf(rejected, deleted), vault.uploadBatch(target, setOf(original)).map { it.first })
                assertEquals(target.device, batch.first().second.getString("device"))
                assertEquals(prefs.device, JSONObject(vault.wire(original)!!).getString("device"))
                vault.applyReceipt(target, batch.map { it.first }, mapOf(1 to "测试拒绝"))
                assertEquals(1, vault.delete(deleted))
                Triple(original, rejected, deleted)
            } finally { vault.close() }
        }
        val vault = Vault(context, prefs)
        try {
            assertEquals(listOf(deleted), vault.pendingDeletes(target))
            assertTrue(vault.pendingDeletes(target, setOf(deleted)).isEmpty())
            assertEquals(mapOf("测试拒绝" to 1), vault.rejectedReasons(includeReasons = true))
            assertEquals(0, vault.pendingCount())
            val originalWire = JSONObject(vault.wire(original)!!)
            val fix = JSONObject(originalWire.toString()).apply {
                put("id", Ids.next())
                put("source", Sources.CORRECTION)
                put("corrects", original)
                put("device", "mac")
                put("body", "Mac 修正")
                remove("source_ref")
            }
            val correction = RecordChange.Correction(fix)
            repeat(2) { vault.applyChanges(target, listOf(correction)) }
            assertEquals("Mac 修正", vault.corrections(original).single().body)
            assertTrue(vault.uploadBatch(target).isEmpty())
            val removal = RecordChange.Delete(original, Sources.NOTE, originalWire.getString("source_ref"))
            repeat(2) { vault.applyChanges(target, listOf(removal, correction)) }
            assertNull(vault.get(original))
            assertNull(vault.get(fix.getString("id")))
            assertNull(vault.ingest(draft))
            assertNotNull(vault.get(rejected))
            assertEquals(listOf(deleted), vault.pendingDeletes(target))
            vault.confirmDeletes(target, listOf(deleted))
            assertTrue(vault.pendingDeletes(target).isEmpty())
        } finally {
            vault.close()
            context.noBackupFilesDir.deleteRecursively()
        }
    }
}
