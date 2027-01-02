package top.jinso.tacit.data

import top.jinso.tacit.sync.observe
import android.content.Context
import android.content.ContextWrapper
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.openPhoneLibrary
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.EncryptedAudioStore
import top.jinso.tacit.audio.hasRemoteSpeech
import top.jinso.tacit.audio.PendingAudioWrites
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.SegmentCleanupFence
import top.jinso.tacit.audio.SegmentDeleteBlock
import top.jinso.tacit.audio.SegmentDeletePlan
import top.jinso.tacit.audio.SegmentRoot
import top.jinso.tacit.backup.CloudFailure
import top.jinso.tacit.backup.CloudIssue
import top.jinso.tacit.backup.CloudAccount
import top.jinso.tacit.backup.DocumentPart
import top.jinso.tacit.backup.DrivePlan
import top.jinso.tacit.backup.DriveState
import top.jinso.tacit.backup.ArchiveIndex
import top.jinso.tacit.backup.ArchiveSelection
import top.jinso.tacit.backup.PhoneBackup
import top.jinso.tacit.backup.PhoneScope
import top.jinso.tacit.backup.PhoneStorage
import top.jinso.tacit.backup.RemoteBytes
import top.jinso.tacit.backup.hexText
import top.jinso.tacit.backup.sha256
import top.jinso.tacit.backup.ArchiveState
import top.jinso.tacit.backup.PhoneLineCatalog
import top.jinso.tacit.backup.SealedPhoneLines
import top.jinso.tacit.backup.PhoneBackupDocument
import top.jinso.tacit.backup.PhoneClip
import top.jinso.tacit.backup.PhoneDocumentTarget
import top.jinso.tacit.backup.PhoneProfile
import top.jinso.tacit.backup.Provider
import top.jinso.tacit.backup.newPhoneBackupKey
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.ParticipantAlias
import top.jinso.tacit.core.LINE_CORRECTION_CONFLICT
import top.jinso.tacit.core.RejectedConversationLine
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.iso
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.applyUploadReceipt
import top.jinso.tacit.sync.phoneBackupReport
import top.jinso.tacit.sync.syncExplicitCleanup
import top.jinso.tacit.sync.uploadBatch
import top.jinso.tacit.ui.hasAskVersions
import top.jinso.tacit.ui.RecordingWindow
import top.jinso.tacit.ui.homeRecordings
import top.jinso.tacit.ui.localActivityText
import java.io.ByteArrayOutputStream
import java.io.File
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID
import java.util.zip.ZipInputStream

@RunWith(AndroidJUnit4::class)
class LocalActivityVaultTest {
    @Test fun archiveConsentAndLineReceiptsAreIndependentDurableAndBoundToTheLiveGrant() = isolated {
        val slot = DriveJoin(UUID.randomUUID().toString(), archiveSession = "a".repeat(64))
        vault.pairSyncConnection(JSONObject().put("hub", destination.hub).put("device", "android-aebagbaf"))
        val connection = checkNotNull(vault.syncConnection()).put("role", "view")
        ComputerBackup.observe(connection, JSONObject().put("target", "drive").put("join", slot.json()), 10_000)
        vault.saveSyncConnection(connection)
        val drive = DrivePlan(checkNotNull(vault.syncConnection().driveTarget()), newPhoneBackupKey())
        checkNotNull(vault.replaceDrivePlan(null, drive))
        fun grant() = checkNotNull(vault.driveArchive())
        assertFalse(grant().plan.enabled)
        val first = record("archive-old")
        val second = record("archive-new")
        val epoch = vault.archiveEpoch()
        val one = "1".repeat(64)
        val two = "2".repeat(64)
        val firstRequest = checkNotNull(vault.replaceArchive(grant(), grant().plan.request()))
        val requested = grant()
        val snapshot = vault.phoneExportSnapshot(cloud = true)
        vault.backupJournal.remember("archive-test-one", byteArrayOf(1))
        vault.stageArchiveLines(listOf(SealedPhoneLines(first, one, byteArrayOf(1))))
        assertNull(vault.archiveLine(first))
        val daily = drive.copy(state = DriveState.WRITTEN, last = 500)
        checkNotNull(vault.replaceDrivePlan(drive, daily))
        assertEquals(firstRequest, vault.archiveChanges.value)
        vault.completeDriveArchive(requested, firstRequest, epoch, snapshot,
            PhoneLineCatalog(one, listOf(one)), "archive-test-one", 600, null, 1)
        assertNull(vault.backupJournal.read("archive-test-one"))
        assertEquals(ArchiveState.WRITTEN, grant().plan.state)
        assertNull(vault.backupLines(first))
        assertEquals(one, vault.archiveLine(first)?.point)
        vault.stageArchiveLines(listOf(SealedPhoneLines(second, two, byteArrayOf(2))))
        reopen()
        assertNull(vault.archiveLine(second))
        assertEquals(one, vault.archiveLine(first)?.point)
        val next = checkNotNull(vault.replaceArchive(grant(), grant().plan.request()))
        vault.backupJournal.remember("archive-test-two", byteArrayOf(2))
        vault.stageArchiveLines(listOf(SealedPhoneLines(second, two, byteArrayOf(2))))
        vault.completeDriveArchive(grant(), next, epoch, vault.phoneExportSnapshot(cloud = true),
            PhoneLineCatalog(two, listOf(two, one)), "archive-test-two", 700, null, 2)
        assertEquals(one, vault.archiveLine(first)?.point)
        assertEquals(two, vault.archiveLine(second)?.point)
        assertEquals(epoch, vault.archiveRecoveryEpoch(drive.key, ArchiveSelection(two, epoch, 2, emptyList())))
        assertThrows(PhoneArchiveChanged::class.java) {
            vault.archiveRecoveryEpoch(drive.key, ArchiveSelection(one, epoch, 1, emptyList()))
        }
        val previous = grant()
        val before = vault.archiveChanges.value
        checkNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "A private kite.",
            method = "manual", corrects = first, private = true)))
        assertNotEquals(epoch, vault.archiveEpoch())
        assertEquals(ArchiveState.CHANGED, grant().plan.state)
        assertNull(vault.archiveLine(first))
        assertNull(vault.replaceArchive(previous, previous.plan.request(), before))
        assertEquals(daily, vault.drivePlan())
        // The main computer stopped and re-enabled the archive while this
        // phone was offline. The daily slot did not change.
        val oldOffer = grant()
        val refresh = checkNotNull(vault.syncConnection())
        val renewal = slot.copy(archiveSession = "b".repeat(64))
        ComputerBackup.observe(refresh, JSONObject().put("target", "drive").put("join", renewal.json()), 20_000)
        vault.saveSyncConnection(refresh)
        assertEquals(daily, vault.drivePlan())
        assertFalse(grant().plan.enabled)
        assertEquals(renewal.archiveSession, grant().session)
        assertEquals(oldOffer.plan.digest, grant().plan.digest)
        assertNull(vault.replaceArchive(oldOffer, oldOffer.plan.request()))
        checkNotNull(vault.replaceArchive(grant(), grant().plan.request()))
        val stopped = grant().plan.copy(state = ArchiveState.STOPPED)
        checkNotNull(vault.replaceArchive(grant(), stopped))
        assertEquals(stopped.digest, grant().plan.digest)
        assertFalse(grant().plan.readable)
        assertEquals(daily, vault.drivePlan())
        val retired = grant()
        checkNotNull(vault.replaceDrivePlan(daily, null))
        assertNull(vault.driveArchive())
        assertNull(vault.archiveLine(second))
        assertNull(vault.replaceArchive(retired, retired.plan.request()))
        checkNotNull(vault.replaceDrivePlan(null, drive.copy(key = newPhoneBackupKey())))
        assertFalse(grant().plan.enabled)
        assertNull(grant().plan.digest)
    }

    @Test fun newPhoneRefusesKnownRollbacksAndForeignFoldersAfterALocalDeletion() = isolated {
        val key = newPhoneBackupKey()
        val initial = ArchiveSelection("1".repeat(64), "foreign.deleted.privacy", 1, emptyList())
        val latest = ArchiveSelection("2".repeat(64), "foreign.deleted.privacy", 2, emptyList())
        vault.archiveRecoveryEpoch(key, initial)
        vault.archiveRecoveryEpoch(key, latest)
        reopen()
        assertThrows(PhoneArchiveChanged::class.java) { vault.archiveRecoveryEpoch(key, initial) }
        assertThrows(PhoneArchiveChanged::class.java) {
            vault.archiveRecoveryEpoch(key, ArchiveSelection(initial.digest, initial.epoch, 2, emptyList()))
        }
        vault.archiveRecoveryEpoch(key, latest)
        pair()
        val local = record("local-withdrawal")
        vault.applyChanges(destination, listOf(RecordChange.Delete(local, null, null)))
        assertThrows(PhoneArchiveChanged::class.java) { vault.archiveRecoveryEpoch(key, latest) }
    }

    @Test fun aDriveGrantCannotMoveOrReviveAndNeverReplacesTheIndependentAccount() = isolated {
        val cloud = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://cloud.example/", "fixture", "independent"),
            newPhoneBackupKey(), last = 2_000, clips = 2)
        vault.saveBackupProfile(cloud.json())
        val cloudChanges = vault.backupChanges.value
        val first = DriveJoin(UUID.randomUUID().toString())
        val next = DriveJoin(UUID.randomUUID().toString())
        var observed = 10_000L
        fun offer(join: DriveJoin?, role: String = "view") {
            val data = checkNotNull(vault.syncConnection()).put("role", role)
            ComputerBackup.observe(data, JSONObject().put("target", "drive").put("join", join?.json()), ++observed)
            vault.saveSyncConnection(data)
        }
        fun pairDrive() = vault.pairSyncConnection(JSONObject().put("hub", destination.hub).put("device", "android-aebagbaf"))
        pairDrive()
        offer(first)
        val plan = DrivePlan(checkNotNull(vault.syncConnection().driveTarget()), newPhoneBackupKey())
        assertNotNull(vault.replaceDrivePlan(null, plan))
        assertNull(vault.replaceDrivePlan(null, plan.copy(key = newPhoneBackupKey())))
        assertEquals(cloudChanges, vault.backupChanges.value)
        assertFalse(vault.syncConnection().toString().contains(plan.key))
        assertFalse(File(context.noBackupFilesDir, "history.db").readBytes().toString(Charsets.ISO_8859_1).contains(plan.key))
        reopen()
        assertEquals(plan, vault.drivePlan())
        assertEquals("audio", phoneBackupReport(vault::backupProfile).getString("mode"))
        val running = plan.requested(300)
        val generation = vault.replaceDrivePlan(plan, running)
        offer(first)
        assertEquals(generation, vault.driveChanges.value)
        offer(next)
        assertNotEquals(generation, vault.driveChanges.value)
        assertNull(vault.replaceDrivePlan(running, running.copy(state = DriveState.WRITTEN, last = 400)))
        offer(first)
        reopen()
        val paused = checkNotNull(vault.drivePlan())
        assertEquals(running.copy(state = DriveState.RECONFIRM), paused)
        assertNull(vault.replaceDrivePlan(paused, plan))
        assertNotNull(vault.replaceDrivePlan(paused, null))
        assertNull(vault.drivePlan())
        assertTrue(PhoneProfile.from(checkNotNull(vault.backupProfile())).key == cloud.key)
        assertTrue(vault.hasBackupProfile())

        for (loss in listOf("permission", "role", "pairing")) {
            val confirmed = plan.copy(key = newPhoneBackupKey())
            assertNotNull(vault.replaceDrivePlan(null, confirmed))
            when (loss) {
                "permission" -> offer(null)
                "role" -> offer(first, "collect")
                else -> { vault.saveSyncConnection(null); pairDrive() }
            }
            assertNull(vault.syncConnection().driveTarget())
            offer(first) // Even a reused device ID and slot cannot re-enable the retired plan.
            assertEquals(DriveState.RECONFIRM, vault.drivePlan()?.state)
            assertNull(vault.replaceDrivePlan(plan, null))
            assertNotNull(vault.replaceDrivePlan(confirmed, null))
        }
        offer(next)
        assertNull(vault.replaceDrivePlan(null, plan)) // Confirmation was for the old directory.
        val fresh = DrivePlan(checkNotNull(vault.syncConnection().driveTarget()), newPhoneBackupKey())
        assertNotNull(vault.replaceDrivePlan(null, fresh))
        vault.saveBackupProfile(null)
        assertFalse(vault.hasBackupProfile())
        assertEquals(fresh, vault.drivePlan())
        assertEquals("off", phoneBackupReport(vault::backupProfile).getString("mode"))
        val stale = checkNotNull(vault.syncConnection())
        assertNotNull(vault.replaceDrivePlan(fresh, fresh.copy(state = DriveState.RECONFIRM)))
        assertNull(vault.syncConnection().driveTarget())
        vault.saveSyncConnection(stale)
        assertNull(vault.syncConnection().driveTarget())
    }

    // An old paired hub could send a private correction. The correction
    // itself belongs to that other device and is not part of a phone backup.
    private fun Fixture.privateFromEarlierComputer(): String {
        pair()
        val root = record("folded-paper")
        val remote = JSONObject(requireNotNull(vault.wire(root))).apply {
            put("id", Ids.next()).put("source", Sources.CORRECTION).put("corrects", root)
            put("device", "mac-fixture").put("sensitivity", "private")
            remove("source_ref")
        }
        vault.applyChanges(destination, listOf(RecordChange.Correction(remote)))
        assertEquals("private", vault.latestCorrection(root)?.sensitivity)
        return root
    }

    @Test fun restoredPrivacyStaysBoundToTheSameArchiveAcrossReopen() = isolated {
        val key = newPhoneBackupKey()
        val cache = context.cacheDir
        val guarded = privateFromEarlierComputer()
        val excluded = record("library-shelf")
        val allowed = record("paper-plane")
        vault.excludeFromSummaries(listOf(excluded))
        val device = Preferences(context).device
        val epoch = vault.archiveEpoch()
        val snapshot = vault.phoneExportSnapshot(cloud = true)
        val pcm = kotlin.random.Random(54).nextBytes(32_000)
        val disk = object : PhoneStorage {
            val files = mutableMapOf<String, ByteArray>()
            override fun delete(name: String, tag: String, version: String?) = error("read-only history")
            override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? = files[name]?.let {
                RemoteBytes(if (head) ByteArray(0) else it.copyOf(), sha256(it).hexText(), it.size.toLong())
            }
            override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
                check(!create || name !in files)
                if (priorTag != null) check(priorTag == files[name]?.let { sha256(it).hexText() })
                files[name] = bytes.copyOf()
            }
        }
        PhoneBackup(disk, key, journal = vault.backupJournal, currentEpoch = vault::archiveEpoch,
            directory = ArchiveIndex(writer = true)).use {
            it.save(PhoneScope.All, epoch, archive = { output ->
                writePhoneArchive({ output }, {}, device, true, ZoneOffset.UTC, Instant.EPOCH,
                    { vault.phoneExportRows(snapshot, it) }, cloudSnapshot = true)
            }, recordings = { listOf(PhoneClip(20_000) { pcm.copyOf() }) },
                verify = { vault.verifyPhoneExport(snapshot) }, commit = { _, receipt -> vault.backupJournal.forget(receipt) })
        }
        isolated {
            pair()
            fun reader(digest: String? = null) = PhoneBackup(disk, key, journal = vault.backupJournal,
                directory = ArchiveIndex(digest))
            fun select() = reader().use { it.archiveSelection { selection -> vault.archiveRecoveryEpoch(key, selection) } }
            val selected = select()
            val point = selected.points.single()
            reader(selected.digest).use { backup ->
                backup.restoreText(cache, point, { vault.archiveRecoveryEpoch(key, selected) }) { input ->
                    readCloudPhoneArchive({ input }, cache,
                        publish = { insert -> vault.restoreArchiveRecords(key, selected, insert) },
                        insert = vault.cloudRecordRestorer())
                }
            }
            reopen()
            assertEquals(setOf(excluded), vault.summaryExclusions(listOf(guarded, excluded, allowed)))
            val again = select()
            assertEquals(selected.digest, again.digest)
            val zip = ByteArrayOutputStream()
            reader(again.digest).use { backup ->
                backup.exportAudio(cache, point, { vault.archiveRecoveryEpoch(key, again) }) { zip }
            }
            ZipInputStream(zip.toByteArray().inputStream()).use {
                assertTrue(it.nextEntry.name.endsWith(".wav"))
                assertArrayEquals(pcm, it.readBytes().drop(44).toByteArray())
            }
            assertEquals("private", vault.get(guarded)?.sensitivity)
            assertFalse(vault.uploadBatch(destination).any { it.first == guarded })
            assertThrows(PhoneArchiveChanged::class.java) { vault.archiveRecoveryEpoch(newPhoneBackupKey(), again) }
            assertThrows(PhoneArchiveChanged::class.java) {
                vault.archiveRecoveryEpoch(key, ArchiveSelection("b".repeat(64), again.epoch, again.revision + 1, again.points))
            }
            vault.excludeFromSummaries(listOf(allowed))
            assertThrows(PhoneArchiveChanged::class.java) { vault.archiveRecoveryEpoch(key, again) }
            vault.delete(allowed)
            reopen()
            assertThrows(PhoneArchiveChanged::class.java) { vault.archiveRecoveryEpoch(key, again) }
        }
    }

    @Test fun encryptedPhoneFileMovesBetweenVaultsAndHonoursBothDeletionHistories() = isolated {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        // Exercise content:// streams on Android, never the user's selected document or vault.
        val dir = File(app.cacheDir, "updates").apply { mkdirs() }
        val file = File.createTempFile("test-drive-", ".tacit-phone", dir)
        try {
            val uri = FileProvider.getUriForFile(app, app.packageName + ".fileprovider", file)
            val resolver = app.contentResolver
            val open = { checkNotNull(resolver.openInputStream(uri)) }
            val target = PhoneDocumentTarget({ checkNotNull(resolver.openOutputStream(uri, "wt")) }, open) { file.delete() }
            val id = record("green-kite")
            val guarded = privateFromEarlierComputer()
            val other = checkNotNull(vault.ingest(draft("purple-kite").copy(private = true, body = "The kite is purple.")))
            val key = newPhoneBackupKey()
            val pcm = kotlin.random.Random(41).nextBytes(32_000)
            val device = Preferences(context).device
            val snapshot = vault.phoneExportSnapshot(cloud = true)
            val source = PhoneBackupDocument(app.cacheDir, vault::backupEpoch, journal = vault.backupJournal)
            val check = { vault.verifyPhoneExport(snapshot) }
            source.save(key, target, vault.backupEpoch(), { out ->
                writePhoneArchive({ out }, {}, device, true, ZoneOffset.UTC, Instant.EPOCH,
                    { vault.phoneExportRows(snapshot, it) }, verify = check, cloudSnapshot = true)
            }, { listOf(PhoneClip(2_000) { pcm.copyOf() }) }, check, check)
            assertTrue(file.length() > 0)
            val bytes = file.readBytes().toString(Charsets.ISO_8859_1)
            assertFalse(bytes.contains("The kite is purple."))
            assertFalse(bytes.contains(pcm.copyOf(32).toString(Charsets.ISO_8859_1)))
            assertNull(vault.backupProfile())
            isolated {
                fun receiver() = PhoneBackupDocument(app.cacheDir, vault::backupEpoch, journal = vault.backupJournal)
                val inspection = receiver().read(key, open, DocumentPart.VERIFY, null) { backup, selected ->
                    backup.inspectRecovery(app.cacheDir, selected, vault::backupEpoch)
                }
                assertEquals(3, inspection.records)
                assertNull(vault.get(id))
                assertNull(vault.get(other))
                val point = inspection.point
                assertEquals(1, point.clips)
                val audio = ByteArrayOutputStream()
                receiver().read(key, open, DocumentPart.AUDIO, point) { backup, selected ->
                    backup.exportAudio(app.cacheDir, selected, vault::backupEpoch) { audio }
                }
                ZipInputStream(audio.toByteArray().inputStream()).use { zip ->
                    assertTrue(zip.nextEntry.name.endsWith(".wav"))
                    val wav = zip.readBytes()
                    assertEquals("RIFF", String(wav, 0, 4))
                    assertArrayEquals(pcm, wav.copyOfRange(44, wav.size))
                    assertNull(zip.nextEntry)
                }
                fun restore() = receiver().read(key, open, DocumentPart.TEXT, point) { backup, selected ->
                    backup.restoreText(app.cacheDir, selected, vault::backupEpoch) { stream ->
                        readCloudPhoneArchive({ stream }, app.cacheDir, publish = vault::restoreCloudRecords,
                            insert = vault.cloudRecordRestorer())
                    }
                }
                pair()
                assertEquals(PhoneImportResult(3, 0), restore())
                reopen()
                assertEquals("private", vault.get(guarded)?.sensitivity)
                val uploads = vault.uploadBatch(destination).map { it.first }
                assertFalse(guarded in uploads)
                assertTrue(id in uploads)
                assertEquals("private", vault.get(other)?.sensitivity)
                assertEquals("The kite is purple.", vault.get(other)?.body)
                vault.delete(id)
                assertEquals(PhoneImportResult(0, 3), restore())
                assertNull(vault.get(id))
                assertNull(vault.backupProfile())
            }
            vault.delete(other)
            val failure = assertThrows(CloudFailure::class.java) {
                source.read(key, open, DocumentPart.PREVIEW, null) { _, _ -> error("stale file") }
            }
            assertEquals(CloudIssue.CHANGED, failure.issue)
        } finally { file.delete() }
    }

    @Test fun participantNamesSurviveReopenAndFollowOnlyProvenRoots() = isolated {
        val scene = "00000000-0000-4000-8000-000000000001"
        val line = "[10:00:00] 对方 1：纸鸢档案今天核对。"
        fun save(clip: String, scope: String?) = requireNotNull(vault.ingest(
            draft(clip).copy(body = line, conversationScene = scope),
        ))
        val anchor = save("paper-kite-first", scene)
        val sibling = save("paper-kite-next", scene)
        val other = save("windmill", "00000000-0000-4000-8000-000000000002")
        val summary = ConversationSummary(anchor, listOf(anchor, sibling), 10, 20, "纸鸢档案", "初稿", emptyList())
        val revisions = requireNotNull(vault.summaryInputRevisions(summary.recordIds))
        assertTrue(vault.saveOwnSummary(summary, revisions))
        vault.setParticipantAlias(anchor, anchor, 0, null, "乔小弦", emptySet())
        assertTrue(vault.ownSummaries().isEmpty())
        assertFalse(vault.saveOwnSummary(summary, revisions))
        reopen()
        assertEquals(line, vault.get(anchor)?.body)
        val local = requireNotNull(vault.participantAliases(sibling, line)["1"])
        assertEquals("乔小弦", local.name)
        val citation = AskEvidence(1, sibling, sibling, Sources.AUDIO, Instant.EPOCH, "", "",
            participantRevision = local.revision)
        assertTrue(vault.hasAskVersions(listOf(citation)))
        assertTrue(vault.participantAliases(other, line).isEmpty())
        pair()
        confirmUploads()
        val pending = vault.pendingParticipantAliases(destination, 20).single()
        assertEquals(local, pending.alias)
        vault.confirmParticipantAlias(destination, pending, JSONObject().put("alias_revision", local.revision))
        val remote = ParticipantAlias("1", "杭纸舟", Ids.next())
        vault.applyChanges(destination, listOf(RecordChange.ParticipantName(AliasChange(sibling, 0, remote))))
        assertEquals(remote, vault.participantAliases(anchor, line)["1"])
        assertFalse(vault.hasAskVersions(listOf(citation)))
        val renamed = citation.copy(participantRevision = remote.revision)
        assertTrue(vault.hasAskVersions(listOf(renamed)))
        vault.delete(anchor)
        assertEquals(remote, vault.participantAliases(sibling, line)["1"])
        vault.setParticipantAlias(sibling, sibling, 0, remote.revision, "", emptySet())
        assertNull(vault.participantAliases(sibling, line)["1"]?.name)
        assertFalse(vault.hasAskVersions(listOf(renamed)))
        vault.delete(sibling)
        assertTrue(vault.participantAliases(sibling, line).isEmpty())
    }

    @Test fun sentenceEditsWorkOfflineAndKeepAConflictingDraftWhenTheMacHasAlreadyWritten() = isolated {
        val root = record("kite-sentence")
        val original = "We are testing a kite."
        val corrected = "We are testing a paper glider."
        val summary = ConversationSummary("paper-kite", listOf(root), 10, 20, "Test kite", "First draft", emptyList())
        assertTrue(vault.saveOwnSummary(summary, requireNotNull(vault.summaryInputRevisions(listOf(root)))))
        val edit = TranscriptLineCorrection(root, 0, original)
        val local = vault.correctConversationLine(root, edit, corrected)
        assertEquals(mapOf(0 to original), vault.previousConversationLines(root, requireNotNull(vault.latestCorrection(root))))
        assertTrue(vault.summaries().isEmpty())
        assertEquals(local, assertThrows(TranscriptLineConflict::class.java) {
            vault.correctConversationLine(root, edit, "We are testing a model plane.")
        }.revisionId)
        reopen()
        assertEquals(corrected, vault.latestCorrection(root)?.body)
        pair()
        val batch = vault.uploadBatch(destination)
        assertEquals(listOf(root, local), batch.map { it.first })
        assertEquals(edit, TranscriptLineCorrection.read(batch.last().second))
        val fromMac = JSONObject(requireNotNull(vault.wire(root))).apply {
            put("id", Ids.next()).put("source", Sources.CORRECTION).put("corrects", root)
            put("device", "mac-fixture").put("body", "We are testing a paper kite.")
            put("t_start", iso(System.currentTimeMillis() + 1000))
            remove("t_end")
            remove("source_ref")
        }
        val conflict = JSONObject().put("current_revision_id", fromMac.getString("id")).put("current_text", fromMac.getString("body"))
        val rejection = JSONObject().put("index", 1).put("status", 409)
            .put("errors", JSONArray(listOf(LINE_CORRECTION_CONFLICT))).put("conflict", conflict)
        vault.applyUploadReceipt(destination, batch.map { it.first }, JSONObject().put("accepted", 1)
            .put("duplicates", 0).put("rejected", JSONArray(listOf(rejection))))
        assertEquals(fromMac.getString("body"), vault.conflictedConversationLines(root)[0]?.awaiting?.currentText)
        // The conversation page offers the newer text; the connection page does not report it as a failed upload.
        assertEquals(emptyMap<String, Int>(), vault.rejectedReasons(includeReasons = true))
        assertEquals(emptyMap<String, Int>(), vault.rejectedReasons(includeReasons = false))
        reopen()
        assertEquals(fromMac.getString("id"), vault.conflictedConversationLines(root)[0]?.awaiting?.revisionId)
        vault.applyChanges(destination, listOf(RecordChange.Correction(fromMac)))
        reopen()
        val current = requireNotNull(vault.latestCorrection(root))
        assertEquals(fromMac.getString("id"), current.id)
        assertEquals(mapOf(0 to RejectedConversationLine(corrected, null)), vault.conflictedConversationLines(root))
        val resolved = vault.correctConversationLine(root, TranscriptLineCorrection(current.id, 0, current.body), corrected)
        assertEquals(root, vault.get(resolved)?.corrects)
        assertEquals(corrected, vault.latestCorrection(root)?.body)
        assertTrue(vault.conflictedConversationLines(root).isEmpty())
        assertEquals(setOf(root, local, current.id, resolved), vault.deleteLocalActivityRecords(setOf(root)))
    }

    @Test fun homeReadsWholeConversationsOnlyForTheSelectedDatesAndRestoredDetail() = isolated {
        val zone = ZoneOffset.UTC
        val today = Instant.now().atZone(zone).toLocalDate()
        val old = today.minusDays(19)
        val end = old.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
        fun save(name: String, time: Long) =
            requireNotNull(vault.ingest(draft(name).copy(start = time, body = "Marker $name.")))
        val first = save("bridge", end - 1000)
        val last = save("gate", end + 1000)
        val hiddenId = save("trail", end - 2000)
        val fresh = save("river", System.currentTimeMillis())
        fun correct(root: String, text: String, hidden: Boolean) {
            requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", text, method = "manual",
                corrects = root, private = hidden)))
        }
        correct(last, "The gate is blue.", false)
        correct(hiddenId, "The trail is closed.", true)
        val scene = AudioConversation("walk", end - 2000, end + 1000, emptyList(), listOf(first, last, hiddenId))
        val full = vault.localActivityText()
        fun read(window: RecordingWindow, restored: String? = null): Map<String, HistoryRecord> {
            val (rows, ids) = vault.homeRecordings(listOf(scene), window, restored)
            assertEquals(full.keys, ids)
            assertEquals(listOf(hiddenId), rows.single { it.private }.records.map { it.id })
            return rows.flatMap { it.records }.associateBy { it.id }
        }
        val home = RecordingWindow(today, zone)
        val index = read(home)
        assertEquals("Marker river.", index.getValue(fresh).body)
        assertTrue(index.filterKeys { it != fresh }.values.all { it.body.isEmpty() })
        val linked = read(home.copy(linked = old.plusDays(1)))
        assertEquals("Marker bridge.", linked.getValue(first).body)
        assertEquals("The gate is blue.", linked.getValue(last).body)
        assertEquals("", linked.getValue(hiddenId).body)
        val restored = read(home, first)
        assertEquals(full.getValue(last), restored.getValue(last))
        assertEquals("", restored.getValue(hiddenId).body)
        val prior = read(RecordingWindow(old, zone))
        assertEquals("", prior.getValue(fresh).body)
        assertEquals(full - fresh, prior - fresh)
        assertEquals(full, vault.localActivityText())
    }

    @Test fun aPhoneDescriptionSurvivesReopenAndResummarizingAndIsRemovedWhenItsRootIsDeleted() = isolated {
        val a = record("paper")
        val b = record("ink")
        val original = vault.get(a)
        val description = "Fold the sample paper into a kite."
        vault.saveLocalActivityDescription(setOf(b, a), description)
        reopen()
        assertEquals(listOf(LocalActivityDescription(setOf(a, b), description)), vault.localActivityDescriptions())
        assertFalse(File(context.noBackupFilesDir, "history.db").readBytes().toString(Charsets.ISO_8859_1).contains(description))
        val summary = ConversationSummary("paper-kite", listOf(a, b), 10, 20, "Test kite", "First draft", emptyList())
        val revision = requireNotNull(vault.summaryInputRevisions(summary.recordIds))
        assertTrue(vault.saveOwnSummary(summary, revision))
        assertTrue(vault.saveOwnSummary(summary.copy(summary = "Updated by the model"), revision))
        assertEquals("Updated by the model", vault.summaries().single().uploadJson().getString("summary"))
        assertEquals(description, vault.localActivityDescriptions().single().text)
        assertEquals(original, vault.get(a))

        vault.delete(b)
        assertTrue(vault.localActivityDescriptions().isEmpty())
        assertNotNull(vault.get(a))
    }

    @Test fun becomingPrivateClearsTheDescriptionForBothLocalAndReceivedCorrections() = isolated {
        val a = record("paper")
        val b = record("ink")
        vault.saveLocalActivityDescription(setOf(a), "First activity")
        vault.saveLocalActivityDescription(setOf(b), "Second activity")
        requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "Fold white paper.",
            method = "manual", corrects = a, private = true)))
        assertEquals(setOf(b), vault.localActivityDescriptions().single().roots)

        pair()
        val remote = JSONObject(requireNotNull(vault.wire(b))).apply {
            put("id", Ids.next()).put("source", Sources.CORRECTION).put("corrects", b)
            put("device", "mac-fixture").put("sensitivity", "private")
            remove("source_ref")
        }
        vault.applyChanges(destination, listOf(RecordChange.Correction(remote)))
        assertTrue(vault.localActivityDescriptions().isEmpty())
    }

    @Test fun deletingABatchRollsBackOnFailureThenRetriesWithDurableExactErasureAndSync() = isolated {
        pair()
        val (a, b, sibling) = listOf("paper", "ink", "string").map(::record)
        confirmUploads()
        val correction = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "Use white paper.",
            method = "manual", corrects = a)))
        confirmUploads()
        vault.saveLocalActivityDescription(setOf(a, b), "Test the kite.")
        failingId = b
        assertThrows(IllegalStateException::class.java) { vault.deleteLocalActivityRecords(linkedSetOf(a, b)) }
        assertEquals(setOf(a, b, sibling), vault.localConversationRecords().map { it.first.id }.toSet())
        assertNotNull(vault.get(correction))
        assertFalse(vault.isRecordDeleted(a))
        assertTrue(vault.pendingActivityAudio().isEmpty())
        assertTrue(vault.pendingDeletes(destination).isEmpty())
        assertEquals("Test the kite.", vault.localActivityDescriptions().single().text)

        failingId = null
        assertEquals(setOf(a, b, correction), vault.deleteLocalActivityRecords(linkedSetOf(a, b)))
        reopen()
        assertTrue(vault.isRecordDeleted(a))
        assertTrue(vault.isRecordDeleted(b))
        assertNull(vault.get(correction))
        assertNotNull(vault.get(sibling))
        assertNull(vault.ingest(draft("paper")))
        assertTrue(vault.localActivityDescriptions().isEmpty())
        assertEquals(setOf(a, b, correction), vault.pendingDeletes(destination).toSet())
        assertEquals(mapOf(a to vault.audioSourceRef("paper"), b to vault.audioSourceRef("ink")),
            vault.pendingActivityAudio().associate { it.id to it.sourceRef })
        vault.finishActivityAudioDeletion(setOf(a, b))
        assertTrue(vault.pendingActivityAudio().isEmpty())
    }

    @Test fun aClearSurvivesRestartBetweenUnlinkingFilesAndFinishingTheVaultReceipt() = isolated {
        val sent = System.currentTimeMillis() - 20_000
        val refs = (0..1024).mapTo(mutableSetOf()) { "voice-$it" }
        vault.receiveExplicitAudio("previous", sent, refs)
        val pending = checkNotNull(vault.pendingExplicitAudio())
        val first = EncryptedAudioStore(context, finishExplicitClear = { _, _ -> error("Vault temporarily closed") })
        val id = first.add(ShortArray(SAMPLE_RATE) { 24 }, sent - 2000)
        assertThrows(IllegalStateException::class.java) { first.clear(pending = pending) }
        assertTrue(first.clearPending)
        assertFalse(first.hasStoredPcm(id))
        reopen()
        assertEquals(pending, vault.pendingExplicitAudio())
        val extra = setOf("later-recording")
        vault.receiveExplicitAudio("next", null, extra)
        val restored = EncryptedAudioStore(context, finishExplicitClear = vault::finishExplicitAudio)
        restored.retryClear()
        assertFalse(restored.clearPending)
        reopen()
        assertEquals(ExplicitAudioHold(null, extra), vault.pendingExplicitAudio())
        EncryptedAudioStore(context, finishExplicitClear = { _, _ -> fail("finished twice") }).retryClear()
    }

    @Test fun oldDirectCleanupWithLostAckCannotEraseTheNextRecordingOnRelayReplay() = isolated {
        pair()
        val first = System.currentTimeMillis() - 240_000
        val requested = first + 120_000
        val store = EncryptedAudioStore(context)
        val old = store.add(ShortArray(SAMPLE_RATE) { 18 }, first - 8000)
        // 0.32 applied the direct request but never recorded receipt, and its ACK was lost.
        store.applyExplicitCleanup(requested, emptySet(), wireRef = vault::audioSourceRef)
        assertFalse(store.hasStoredPcm(old))
        val next = store.add(ShortArray(SAMPLE_RATE) { 62 }, first + 60_000)
        val pcm = store.pcm(next)
        val retry = JSONObject().put("purge_before", Instant.ofEpochMilli(requested).toString())
            .put("delete_conversations", JSONArray())
        val request = JSONObject().put("op", "audio.sync").put("at", first + 180_000)
            .put("box", "down").put("ids", JSONArray())
            .put("reply", JSONObject().put("status", 200).put("body", retry))
        vault.saveSyncConnection(vault.syncConnection()!!.put("relay", JSONObject().put("down", "down"))
            .put("relayJournal", JSONObject().put("retry", request)))
        upgradeWithoutAudioReceipts()
        repeat(2) {
            val purge = checkNotNull(vault.receiveExplicitAudio(destination.hub, requested, emptySet()))
            store.applyExplicitCleanup(purge.before, emptySet(), wireRef = vault::audioSourceRef)
            assertTrue("Lost ACK cannot turn a later poll into the first receipt", store.hasStoredPcm(next))
            assertArrayEquals(pcm, store.pcm(next), 0f)
            assertNull(purge.before)
            assertEquals(requested, vault.pendingExplicitAudio()!!.before)
            reopen()
        }
    }

    @Test fun directRetryAfterUpgradeProtectsTheFirstUnprovenPurgeButNotANewOne() = isolated {
        pair()
        val retry = System.currentTimeMillis() - 8000
        upgradeWithoutAudioReceipts()
        reopen()
        assertEquals(retry, vault.receiveExplicitAudio("unrelated", retry, emptySet())!!.before)
        val purge = checkNotNull(vault.receiveExplicitAudio(destination.hub, retry, emptySet()))
        assertNull(purge.before)
        assertEquals(retry, purge.verifyBefore)
        reopen()
        assertNull(vault.receiveExplicitAudio(destination.hub, retry, emptySet())!!.before)
        assertEquals(retry + 1000, vault.receiveExplicitAudio(destination.hub, retry + 1000, emptySet())!!.before)
    }

    @Test fun rePairingAnOldComputerCannotUseAnEmptyPollForAnotherDeviceAsReceiptProof() = isolated {
        pair()
        val first = System.currentTimeMillis() - 240_000
        val requested = first + 120_000
        val store = EncryptedAudioStore(context)
        val next = store.add(ShortArray(SAMPLE_RATE) { 39 }, first + 60_000)
        val raw = store.pcm(next)
        // 0.32 acknowledged the purge. The hub reports an empty poll to that device,
        // but can resend the same cutoff to a new device ID after re-pairing.
        upgradeWithoutAudioReceipts()
        assertNull(vault.receiveExplicitAudio(destination.hub, null, emptySet()))
        vault.saveSyncConnection(null)
        reopen()
        vault.pairSyncConnection(JSONObject().put("hub", destination.hub).put("device", "replacement"))
        reopen()
        val replay = checkNotNull(vault.receiveExplicitAudio(destination.hub, requested, emptySet()))
        store.applyExplicitCleanup(replay.before, emptySet(), wireRef = vault::audioSourceRef)
        assertTrue("Re-pair must not extend the old purge", store.hasStoredPcm(next))
        assertArrayEquals(raw, store.pcm(next), 0f)
        assertNull(replay.before)
        assertEquals(requested, replay.verifyBefore)
        val current = requested + 5000
        assertEquals(current, vault.receiveExplicitAudio(destination.hub, current, emptySet())!!.before)
    }

    @Test fun aFreshEmptyPollAfterUpgradeLetsTheNextPurgeUseThePhoneClock() = isolated {
        pair()
        upgradeWithoutAudioReceipts()
        runBlocking {
            syncExplicitCleanup({ op, _ ->
                assertEquals("audio.sync", op)
                JSONObject().put("purge_before", JSONObject.NULL).put("delete_conversations", JSONArray())
            }, receive = { time, refs -> vault.receiveExplicitAudio(destination.hub, time, refs) }) { _, _ ->
                fail("An empty poll must not touch recordings")
            }
        }
        reopen()
        val now = System.currentTimeMillis()
        assertEquals(now, vault.receiveExplicitAudio(destination.hub, now + 60_000, emptySet(), now)!!.before)
    }

    @Test fun anOldAudioOnlyReplyProtectsTheRecordingUntilItsRemovalIsVerified() = isolated {
        pair()
        val sent = System.currentTimeMillis() - 180_000
        val requested = sent + 120_000
        val store = EncryptedAudioStore(context)
        val id = store.add(ShortArray(SAMPLE_RATE) { 39 }, sent + 60_000)
        val raw = store.pcm(id)
        val cleanup = JSONObject().put("purge_before", Instant.ofEpochMilli(requested).toString())
            .put("delete_conversations", JSONArray())
        val audio = JSONObject().put("op", "audio.sync").put("at", sent).put("box", "down").put("ids", JSONArray())
            .put("reply", JSONObject().put("status", 200).put("body", cleanup))
        vault.saveSyncConnection(vault.syncConnection()!!.put("relay", JSONObject().put("down", "down"))
            .put("relayJournal", JSONObject().put("audio", audio)))
        reopen()
        assertFalse(vault.hasPendingRemoteAudio())
        assertEquals(requested, vault.pendingExplicitAudio()!!.before)
        repeat(2) {
            val purge = vault.receiveExplicitAudio(destination.hub, requested, emptySet())!!
            assertNull(purge.before)
            assertEquals(requested, purge.verifyBefore)
            assertArrayEquals(raw, store.pcm(id), 0f)
            reopen()
            assertEquals(requested, vault.pendingExplicitAudio()!!.before)
        }
    }

    @Test fun anUncommittedRelayReceiptBlocksOpeningAndRetriesWithoutLosingTheHold() = isolated {
        pair()
        val store = EncryptedAudioStore(context)
        val clip = store.add(ShortArray(SAMPLE_RATE) { 41 }, System.currentTimeMillis() - 30_000)
        val ref = vault.audioSourceRef(clip)
        val cleanup = JSONObject().put("delete_conversations", JSONArray(listOf(ref)))
        val entry = JSONObject().put("op", "audio.sync").put("box", "down").put("ids", JSONArray())
            .put("reply", JSONObject().put("status", 200).put("body", cleanup))
        vault.saveSyncConnection(vault.syncConnection()!!.put("relay", JSONObject().put("down", "down"))
            .put("relayJournal", JSONObject().put("retry", entry)))
        // Simulate a disk failure after the hold is durable, before marking this reply as checked.
        vault.close()
        editClosedDatabase { db ->
            db.execSQL("""CREATE TRIGGER fail_receipt BEFORE INSERT ON sync_connection
                WHEN json_extract(NEW.data,'$.relayJournal.retry.audioChecked')=1
                BEGIN SELECT RAISE(ABORT,'cannot commit receipt'); END""")
        }
        assertThrows(android.database.sqlite.SQLiteException::class.java) { reopenClosed() }
        editClosedDatabase { db ->
            db.rawQuery("SELECT ref FROM pending_explicit_audio", emptyArray<String>()).use {
                assertTrue(it.moveToFirst())
                assertEquals(ref, it.getString(0))
                assertFalse(it.moveToNext())
            }
            db.execSQL("DROP TRIGGER fail_receipt")
        }
        reopenClosed()
        val hold = checkNotNull(vault.pendingExplicitAudio())
        assertEquals(ExplicitAudioHold(null, setOf(ref)), hold)
        assertTrue(store.hasRemoteSpeech(hold.refs, vault::audioSourceRef))
        store.applyExplicitCleanup(null, hold.refs, wireRef = vault::audioSourceRef)
        assertFalse(store.hasStoredPcm(clip))
        vault.finishExplicitAudio(null, hold.refs)
        reopen()
        assertNull(vault.pendingExplicitAudio())
    }

    @Test fun upgradingWithAuthenticatedButUnappliedRelayRepliesFencesTheFirstExportAndRetry() = isolated {
        pair()
        val root = record("unopened-page")
        val edit = checkNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "Use indigo paper.",
            method = "manual", corrects = root)))
        assertEquals(listOf(root, edit), vault.uploadBatch(destination).map { it.first })
        val other = record("not-selected")
        // The old delivery journal only had a request time. A late upgrade must not
        // give a fast computer permission to delete recordings made in the meantime.
        val sent = System.currentTimeMillis() - 60_000
        val future = sent + 600_000
        fun reply(op: String, body: JSONObject, box: String = "down", status: Int = 200) = JSONObject()
            .put("op", op).put("box", box).put("at", sent).put("ids", JSONArray())
            .put("reply", JSONObject().put("status", status).put("body", body))
        fun page(id: String) = JSONObject().put("more", false).put("cursor", 5)
            .put("changes", JSONArray().put(JSONObject().put("seq", 5).put("kind", "delete").put("id", id)))
        val cleanup = JSONObject().put("purge_before", Instant.ofEpochMilli(future).toString())
            .put("delete_conversations", JSONArray(listOf("audio:old", "cut-fragment")))
        val journal = JSONObject().put("one", reply("sync", page(root)).put("cursor", 4))
            .put("two", reply("audio.sync", cleanup))
            .put("wrong-box", reply("sync", page(other), "previous"))
            .put("rejected", reply("sync", page(other), status = 400))
            .put("invalid", reply("sync", page(other)).put("cursor", 6))
            .put("pending", JSONObject().put("op", "sync").put("box", "down").put("at", sent).put("ids", JSONArray()))
        vault.saveSyncConnection(vault.syncConnection()!!.put("relay", JSONObject().put("down", "down"))
            .put("relayJournal", journal))
        vault.saveBackupProfile(JSONObject())
        val previousEpoch = vault.backupEpoch()
        reopen()
        assertEquals(setOf(root, edit), vault.pendingAudioWithdrawals())
        assertNotEquals(previousEpoch, vault.backupEpoch())
        assertTrue("The first recovered withdrawal must schedule cloud revocation", backupDeletionQueued)
        assertEquals(setOf(root, edit), vault.withdrawnTimelineIds(setOf(root, edit, other)))
        assertTrue(vault.deletedRecordIds(setOf(root, edit)).isEmpty())
        assertFalse(vault.canRetryUpload(destination, root))
        assertFalse(vault.canRetryUpload(destination, edit))
        assertEquals(listOf(other), vault.uploadBatch(destination).map { it.first })
        assertThrows(PhoneArchiveChanged::class.java) { vault.verifyPhoneExport(vault.phoneExportSnapshot(cloud = true)) }
        val held = checkNotNull(vault.pendingExplicitAudio())
        assertEquals(setOf("audio:old"), held.refs)
        assertTrue(checkNotNull(held.before) in sent..System.currentTimeMillis())
        assertNull(vault.receiveExplicitAudio(destination.hub, future, held.refs)!!.before)
        // Recovery never sends an ACK or removes a recording. A full clear can
        // finish independently, even if the cached page is still waiting for ACK.
        assertNotNull(vault.get(root))
        assertTrue(vault.syncConnection()!!.getJSONObject("relayJournal").getJSONObject("one").has("reply"))
        vault.finishExplicitAudio(held.before, held.refs)
        backupDeletionQueued = false
        reopen()
        assertNull(vault.pendingExplicitAudio())
        assertEquals(setOf(root, edit), vault.pendingAudioWithdrawals())
        assertTrue("A persisted hold must re-arm a lost cloud job", backupDeletionQueued)
        vault.saveBackupProfile(null)
        backupDeletionQueued = false
        reopen()
        assertFalse("Stopping cloud backup must also stop the retry", backupDeletionQueued)
    }

    @Test fun aDeferredRemoteDeletionSurvivesRestartBeforeRetryingAnUnconfirmedUpload() = isolated {
        pair()
        val root = record("untied-kite")
        val edit = checkNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "Use white paper.",
            method = "manual", corrects = root)))
        // The computer accepted the upload but its reply never reached this phone.
        assertEquals(listOf(root, edit), vault.uploadBatch(destination).map { it.first })
        assertTrue(vault.canRetryUpload(destination, root))
        val withdrawal = RecordChange.Delete(root, null, null)
        val beforeDelete = vault.phoneExportSnapshot(cloud = true)
        val published = vault.backupEpoch()
        assertEquals(setOf(root), vault.prepareAudioDeletions(destination, listOf(withdrawal)))
        assertThrows(PhoneArchiveChanged::class.java) { vault.verifyPhoneExport(beforeDelete) }
        val waitingEpoch = vault.backupEpoch()
        assertNotEquals(published, waitingEpoch)
        reopen()
        assertEquals(waitingEpoch, vault.backupEpoch())
        assertThrows(PhoneArchiveChanged::class.java) { vault.verifyPhoneExport(vault.phoneExportSnapshot(cloud = true)) }
        val independent = record("second-kite")
        assertFalse("a restarted relay must not retransmit the withdrawn recording", vault.canRetryUpload(destination, root))
        assertFalse(vault.canRetryUpload(destination, edit))
        // This remains a delivery hold, not a permanent change of the source or its legacy delivery status.
        assertNotNull(vault.uploadableWire(root))
        assertNotNull(vault.uploadableWire(edit))
        assertEquals(listOf(independent), vault.uploadBatch(destination).map { it.first })
        assertEquals(1, vault.pendingCount())
        assertNotNull(vault.get(root))
        vault.applyChanges(destination, listOf(withdrawal))
        reopen()
        assertTrue(vault.isRecordDeleted(root))
        assertNull(vault.get(edit))
        assertTrue(vault.pendingAudioWithdrawals().isEmpty())
        vault.verifyPhoneExport(vault.phoneExportSnapshot(cloud = true))
        assertEquals(listOf(independent), vault.uploadBatch(destination).map { it.first })
    }

    @Test fun aPurgeDeferredByAPreparedCutKeepsItsFirstPhoneTimeAfterRestart() = isolated {
        pair()
        val first = System.currentTimeMillis() - 60_000
        val requested = first + 30_000
        val wire = Instant.ofEpochMilli(requested).toString()
        val old = EncryptedAudioStore(context).add(ShortArray(SAMPLE_RATE) { 7 }, first - 1_000)
        val plan = SegmentDeletePlan(destination.hub, "op", "fixture", "v1", 0, 1, 0L..5L,
            listOf(SegmentDeleteBlock(old, 0, SAMPLE_RATE, "sample")),
            listOf(SegmentRoot(Ids.next(), old, emptyList())))
        val fence = SegmentCleanupFence(plan, first - 1_000, vault::audioSourceRef)
        val acks = mutableListOf<String>()
        fun receive(now: Long, pending: SegmentCleanupFence?) = runBlocking {
            syncExplicitCleanup({ op, body ->
                when (op) {
                    "audio.sync" -> JSONObject().put("purge_before", wire).put("delete_conversations", JSONArray())
                    "audio.sync.ack" -> {
                        acks += body.getString("purged_at")
                        JSONObject().put("acknowledged", true)
                    }
                    else -> error(op)
                }
            }, pending, receive = { time, refs -> vault.receiveExplicitAudio(destination.hub, time, refs, now) }) { purge, refs ->
                requireNotNull(purge)
                EncryptedAudioStore(context).applyExplicitCleanup(purge.before, refs, wireRef = vault::audioSourceRef)
            }
        }
        receive(first, fence)
        assertTrue(acks.isEmpty())
        assertTrue(EncryptedAudioStore(context).hasStoredPcm(old))
        val samples = ShortArray(SAMPLE_RATE) { 13 }
        val fresh = EncryptedAudioStore(context).add(samples, first + 5_000)
        reopen()
        receive(first + 20_000, null)
        val recovered = EncryptedAudioStore(context)
        assertEquals(listOf(wire), acks)
        assertFalse(recovered.hasStoredPcm(old))
        assertTrue("A deferred purge must not erase a later recording", recovered.hasStoredPcm(fresh))
        assertArrayEquals(FloatArray(samples.size) { samples[it] / 32768f }, recovered.pcm(fresh), 0f)
    }

    @Test fun repeatedPurgeFromAFastComputerKeepsTheNewSamplesAcrossRestart() = isolated {
        pair()
        val first = System.currentTimeMillis() - 60_000
        val requested = first + 100
        val wireTime = Instant.ofEpochMilli(requested).toString()
        var store = EncryptedAudioStore(context)
        var writes = PendingAudioWrites()
        fun receive(now: Long, acknowledged: Boolean) = runBlocking {
            syncExplicitCleanup({ op, body ->
                when (op) {
                    "audio.sync" -> JSONObject().put("purge_before", wireTime).put("delete_conversations", JSONArray())
                    "audio.sync.ack" -> {
                        assertEquals(wireTime, body.getString("purged_at"))
                        JSONObject().put("acknowledged", acknowledged)
                    }
                    else -> error(op)
                }
            }, receive = { time, refs -> vault.receiveExplicitAudio(destination.hub, time, refs, now) }) { purge, refs ->
                requireNotNull(purge)
                store.applyExplicitCleanup(purge.before, refs, beforeErase = { writes.forgetBefore(purge) },
                    wireRef = vault::audioSourceRef)
            }
        }
        val start = first - 5_000L
        val old = store.add(ShortArray(SAMPLE_RATE) { 9 }, start)
        assertThrows(IllegalStateException::class.java) { receive(first, acknowledged = false) }
        assertFalse(store.hasStoredPcm(old))
        val pcm = ShortArray(30 * SAMPLE_RATE) { (it % 217 + 1).toShort() }
        val skip = writes.samplesToSkip(start, pcm.size)
        assertEquals(5 * SAMPLE_RATE, skip)
        val fresh = store.add(pcm.copyOfRange(skip, pcm.size), first)
        reopen()
        store = EncryptedAudioStore(context)
        writes = PendingAudioWrites()
        receive(first + 30_000, acknowledged = true)
        assertEquals(skip, writes.samplesToSkip(start, pcm.size))
        assertArrayEquals(FloatArray(pcm.size - skip) { pcm[it + skip] / 32768f }, store.pcm(fresh), 0f)
        // Neither a different computer nor a new request inherits the old phone boundary.
        assertEquals(requested, vault.receiveExplicitAudio("other-hub", requested, emptySet(), first + 30_000)!!.before)
        val next = vault.receiveExplicitAudio(destination.hub, first + 20_000, emptySet(), first + 30_000)!!
        store.applyExplicitCleanup(next.before, emptySet(), wireRef = vault::audioSourceRef)
        assertFalse(store.hasStoredPcm(fresh))
    }

    // Regression: a plain JOIN let SQLite walk every recording per call; a long conversation then took ~9 s to open.
    @Test fun checkingWhetherALineCanBeEditedLooksUpOnlyTheGivenRecords() = isolated {
        val roots = (1..40).map { record("kite-$it") }
        assertTrue(vault.canCorrectConversationLine(roots.first()))
        val plan = vault.localActivityRecordsPlan()
        assertTrue(plan.toString(), plan.first().contains("members"))
        assertTrue(plan.toString(), plan.none { it.startsWith("SCAN r") || it.contains("(source=?)") })
    }

    private class Fixture(val context: Context) {
        val destination = SyncDestination("fixture-hub", "android-fixture")
        private val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        var failingId: String? = null
        var backupDeletionQueued = false
        var vault = open()
        private fun open() = openPhoneLibrary(context, prefs, EncryptedAudioStore(context), Any(),
            onTranscriptInvalidated = { check(it != failingId) },
            onBackupDeletion = { backupDeletionQueued = true }).vault
        fun reopen() { vault.close(); reopenClosed() }
        fun reopenClosed() { vault = open() }
        fun editClosedDatabase(edit: (SQLiteDatabase) -> Unit) {
            val key = Keys(context).databaseKey(true)
            try {
                SQLiteDatabase.openOrCreateDatabase(File(context.noBackupFilesDir, "history.db"), key, null, null).use(edit)
            } finally { key.fill(0) }
        }
        fun upgradeWithoutAudioReceipts() {
            vault.close()
            editClosedDatabase {
                it.execSQL("DROP TABLE IF EXISTS audio_purge_receipts")
                it.execSQL("DROP TABLE IF EXISTS legacy_audio_hubs")
            }
            reopenClosed()
        }
        fun pair() = vault.pairSyncConnection(JSONObject().put("hub", destination.hub).put("device", destination.device))
        fun confirmUploads() {
            val batch = vault.uploadBatch(destination).map { it.first }
            vault.applyUploadReceipt(destination, batch, JSONObject().put("accepted", batch.size)
                .put("duplicates", 0).put("rejected", JSONArray()))
        }
        fun draft(clip: String) = Draft(Sources.AUDIO, "Fixture", "We are testing a kite.",
            sourceRef = "audio:$clip", method = "asr")
        fun record(clip: String) = requireNotNull(vault.ingest(draft(clip)))
    }

    private fun isolated(test: Fixture.() -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "local-activity-${UUID.randomUUID()}"
        val dir = File(base.noBackupFilesDir, name)
        val keys = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(keys::add), mode)
        }
        val fixture = Fixture(context)
        try {
            fixture.test()
        } finally {
            fixture.vault.close()
            dir.deleteRecursively()
            keys.forEach(base::deleteSharedPreferences)
        }
    }
}
