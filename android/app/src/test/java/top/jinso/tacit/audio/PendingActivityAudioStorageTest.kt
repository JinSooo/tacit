package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.util.concurrent.Executor
import javax.crypto.spec.SecretKeySpec

/** A cut block lost its entire index. Only the Vault's links and encrypted samples survived. */
class PendingActivityAudioStorageTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 7 }, "AES") }
    private val now = System.currentTimeMillis()
    private val day = 86_400_000L
    private val pending = mutableSetOf("withdrawn")
    private var failUpgrade = false
    private val settings = object : LocalAudioSettings {
        override var retentionDays = 0
        override var localAudioVersion = 0
            set(value) {
                if (failUpgrade) throw IOException("Interrupted upgrade")
                field = value
            }
    }
    private lateinit var old: String
    private lateinit var before: ByteArray
    private val file get() = temp.root.resolve("$old.pcm.enc")
    private val fresh = ShortArray(SAMPLE_RATE) { (it % 137 + 12).toShort() }

    @Before fun loseIndex() {
        val initial = jvmAudioStore(temp.root, key)
        old = initial.add(ShortArray(SAMPLE_RATE) { 53 }, now - 5 * day)
        assertTrue(file.setLastModified(now - 5 * day))
        before = file.readBytes()
        assertTrue(temp.root.resolve(AUDIO_INDEX_DB).delete())
    }

    private inner class Process(failClipCommit: Boolean = false) {
        val lock = Any()
        var attempts = 0
        var ioFailure = false
        val store = EncryptedAudioStore(temp.root, key, openIndex = { path, _, _ ->
            val db = JsonFileAudioIndex(path)
            if (!failClipCommit) db else object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    if (change.clips.isNotEmpty()) throw IOException("Interrupted clip commit")
                    db.write(change)
                }
            }
        }, syncDirectory = {},
            readFragmentClips = { mapOf("withdrawn" to old, "sibling" to old) })
        private val barrier = LocalAudioBarrier(lock) {
            initializeLocalAudio(store, settings, { null }, {}, {})
            loadQueue()
            store.saveGaps.load()
            assertTrue(store.recoverDailyAudio(settings.retentionDays, now) { AudioStage.QUEUE })
        }
        private fun loadQueue() { access.activityAudioPending = pending.isNotEmpty() }
        val access = AudioStorageAccess(lock, barrier, store, settings, { assertTrue(Thread.holdsLock(lock)) }) {
            assertTrue(Thread.holdsLock(lock))
            attempts++
            if (ioFailure) throw IOException("Interrupted checkpoint")
            store.deleteRecords(pending) { false }
            pending.clear()
            loadQueue()
        }

        fun save(days: Int, approved: Int = 0) = access.saveRetention(days, approved)

        fun local(batch: PendingActivityAudio): LocalRecordings {
            barrier.require()
            return synchronized(lock) {
                access.localRecordingsLocked(LocalRecordings(store) { settings.retentionDays }, { it }) { batch }
            }
        }

        fun blocked() {
            val previous = attempts
            assertThrows(IllegalStateException::class.java) { access.requireContent() }
            assertEquals(previous + 1, attempts)
            assertEquals(setOf("withdrawn"), pending)
            assertArrayEquals(before, file.readBytes())
        }
    }

    @Test fun aCheckedPrefixSurvivesRestartWithoutReplayingThePendingErasureOnEveryAppend() {
        val first = Process()
        first.blocked()
        val block = DailyBlock(now, "new-run", 0, "daily", null)
        val draft = DailyAudioWrites(Executor(Runnable::run)).Draft(block)
        for (size in listOf(fresh.size / 2, fresh.size)) draft.protect(fresh, size) { offset, part ->
            first.access.writeCapture { first.store.dailyJournal.append(block, offset, part) }
        }
        val journal = temp.root.resolve("daily-pending/${block.id}.enc")
        assertTrue("Both verified parts must reach the journal", journal.isFile)
        assertEquals(1, first.attempts)
        val reopened = Process()
        reopened.blocked()
        assertFalse(journal.exists())
        assertArrayEquals(FloatArray(fresh.size) { fresh[it] / 32768f }, reopened.store.pcm(block.id), 0f)
        assertEquals(block.id, reopened.store.clips().single().audioClipId())
    }

    @Test fun readsRecoverNewSpeechOnlyAfterAnIdentifiedRangeFailureAndStayStrictForIo() {
        val batch = PendingActivityAudio(listOf(AudioRecordDeletion("withdrawn", "cut-first")))
        val run = Process()
        val id = run.access.writeCapture { run.store.add(fresh, now, captureStamp = batch.stamp) }
        run.ioFailure = true
        assertThrows(IOException::class.java) { run.local(batch) }
        assertEquals(AudioCleanupProblem.RETRY, run.access.cleanupProblem.value)
        run.ioFailure = false
        repeat(3) {
            val local = run.local(batch)
            assertEquals(listOf(id), local.queries.listClips().map { it.id })
            assertTrue(local.queries.listSpeakers().isEmpty())
            assertEquals(AudioCleanupProblem.UNKNOWN_RANGE, run.access.cleanupProblem.value)
            assertFalse(local.store.hasStoredPcm(old))
        }
        assertEquals(2, run.attempts)
        run.blocked() // A strict reader still retries, never reports the deletion as complete.
        assertEquals(1, run.save(3))
        assertEquals(0, settings.retentionDays)
        assertArrayEquals(before, file.readBytes())
        assertEquals(0, run.save(3, approved = 1))
        assertNull(run.access.cleanupProblem.value)
        assertTrue(pending.isEmpty())
        assertFalse(file.exists())
        assertSame(run.store, run.local(batch).store)
        assertTrue(run.store.exists(id))
    }

    @Test fun aDeletionBetweenTheFirstCheckpointAndStopCannotRelabelTheRecording() {
        val writes = DailyAudioWrites(Executor(Runnable::run))
        for (first in listOf(null, "A")) {
            val draft = writes.Draft(DailyBlock(now, "microphone", 0, "session", null))
            val header = draft.header(first)
            assertEquals(first, header.captureStamp)
            assertSame(header, draft.header("B"))
            assertSame(header, draft.header(null))
        }
    }

    @Test fun onlyTheBatchAuthenticatedWithTheFirstJournalEntryCanReopenRecoveredAudio() {
        val batch = PendingActivityAudio(listOf(AudioRecordDeletion("withdrawn", "cut-first")))
        val run = Process()
        run.blocked()
        val newer = DailyBlock(now - 120_000, "a", 0, "current", null, captureStamp = batch.stamp)
        val unmarked = DailyBlock(now, "b", 0, "old", null)
        val another = DailyBlock(now + 10_000, "c", 0, "different", null, captureStamp = "unrelated")
        for (block in listOf(newer, unmarked, another)) {
            val half = fresh.size / 2
            run.access.writeCapture {
                run.store.dailyJournal.append(block, 0, fresh.copyOf(half))
                run.store.dailyJournal.append(block.copy(captureStamp = batch.stamp), half, fresh.copyOfRange(half, fresh.size))
            }
        }
        repeat(2) {
            val reboot = Process()
            reboot.blocked()
            val disk = reboot.store
            val view = reboot.local(batch).store
            assertEquals(setOf(newer.id, unmarked.id, another.id), disk.clips().mapTo(hashSetOf()) { it.audioClipId() })
            assertEquals(listOf(newer.id), view.clips().map { it.audioClipId() })
            assertArrayEquals(FloatArray(fresh.size) { fresh[it] / 32768f }, view.pcm(newer.id), 0f)
            for (id in listOf(old, unmarked.id, another.id)) {
                assertTrue(disk.hasStoredPcm(id))
                assertThrows(IllegalStateException::class.java) { view.pcm(id) }
            }
            assertEquals(0, settings.retentionDays)
            assertArrayEquals(before, file.readBytes())
        }
    }

    @Test fun aQueuedFullBlockSurvivesAnOrdinaryStopAndRestart() {
        val run = Process()
        run.blocked()
        val queue = PendingAudioWrites()
        val session = CaptureSession()
        val pcm = ShortArray(AUDIO_CLIP_SECONDS * SAMPLE_RATE) { fresh[it % fresh.size] }
        queue.enqueuePcm(Executor(Runnable::run), "run", now, pcm, session, { session.next() }, {},
            checkNotNull(queue.reserve())) { copy ->
            run.access.writeCapture(preloadIndex = true) {
                run.store.add(copy, now, captureRun = "run", dailySession = session.dailyId)
            }
        }
        val reopened = Process()
        reopened.blocked()
        assertEquals("The full write must commit even without a checkpoint", 1, reopened.store.clips().size)
        val saved = reopened.store.clips().single()
        assertEquals(session.dailyId, saved.getString("dailySession"))
        assertArrayEquals(FloatArray(pcm.size) { pcm[it] / 32768f }, reopened.store.pcm(saved.audioClipId()), 0f)
        assertEquals(1, run.attempts)
    }

    @Test fun anInterruptedNewIndexCommitRecoversTheLongerStopFileAndOnlyItsGap() {
        val run = Process(failClipCommit = true)
        val batch = PendingActivityAudio(listOf(AudioRecordDeletion("withdrawn", "cut-first")))
        val block = DailyBlock(now, "new-run", 0, "daily", null, captureStamp = batch.stamp)
        val full = fresh + ShortArray(SAMPLE_RATE) { 42 }
        // First use after restart is the recorder, before any content query.
        run.access.writeCapture { run.store.dailyJournal.append(block, 0, fresh) }
        run.blocked()
        assertThrows(IOException::class.java) {
            run.access.writeCapture(preloadIndex = true) { run.store.add(full, now, id = block.id, captureStamp = block.captureStamp) }
        }
        assertTrue(run.store.hasStoredPcm(block.id))
        assertNull(run.store.clip(block.id))
        run.access.writeCapture { run.store.saveGaps.failed(now - 500, now + 2_000) }
        val reopened = Process()
        reopened.blocked()
        assertEquals(listOf(AudioSaveGap(now - 500, now)), reopened.store.saveGaps.pending)
        assertEquals(block.id, reopened.store.clips().single().audioClipId())
        val visible = reopened.local(batch).store
        assertTrue(visible.exists(block.id))
        assertArrayEquals(FloatArray(full.size) { full[it] / 32768f }, reopened.store.pcm(block.id), 0f)
    }

    @Test fun aPreviewWarnsOnlyForTheSelectedUnindexedRecordingWithoutErasingIt() {
        val run = Process()
        run.blocked()
        val recent = run.store.add(fresh, now)
        assertTrue(run.store.hasUnknownRecordingRange(setOf("unknown")) { it == old })
        assertFalse(run.store.hasUnknownRecordingRange(setOf("fresh")) { it == recent })
        assertFalse(run.store.hasUnknownRecordingRange(setOf("text-only")) { false })
        assertArrayEquals(before, file.readBytes())
        assertTrue(run.store.exists(recent))
        assertEquals(setOf("withdrawn"), pending)
    }

    @Test fun foreverAndStorageTotalsAreReadableWhileContentIsFenced() {
        val run = Process()
        run.blocked()
        assertEquals(0, run.access.savedRetentionDays())
        val queries = AudioQueries(run.store, AudioLedger(run.store), { settings.retentionDays })
        val (days, usage) = run.access.retentionSettings(queries) { false }
        assertEquals(0, days)
        assertEquals(0, usage.clips)
        assertEquals(1, usage.storedClips)
        assertFalse(usage.canClear)
        assertTrue(usage.canRestore)
        run.blocked()
    }

    @Test fun retentionShowsTheSameFilesItCountsInTheConfirmation() {
        val run = Process()
        run.blocked()
        val recent = run.store.add(fresh, now)
        val queries = AudioQueries(run.store, AudioLedger(run.store), { settings.retentionDays })
        fun count() = run.access.retentionSettings(queries) { false }.second.storedClips
        assertEquals(2, count())
        assertEquals(1, run.save(3))
        assertEquals(2, count())
        assertArrayEquals(before, file.readBytes())
        assertEquals(0, run.save(3, approved = 1))
        assertEquals(1, count())
        assertFalse(file.exists())
        assertTrue(run.store.exists(recent))
        assertTrue(pending.isEmpty())
    }

    @Test fun shortenOnlyWithFreshApprovalAndNeverAcknowledgeBeforeTheIndexCheckpoints() {
        val run = Process()
        run.blocked()
        val recent = run.store.add(fresh, now)
        assertEquals(1, run.save(3))
        assertEquals(0, settings.retentionDays)
        run.blocked()
        val older = run.store.add(fresh, now - 4 * day)
        assertEquals(2, run.save(3, approved = 1))
        assertEquals(0, settings.retentionDays)
        assertTrue(run.store.hasStoredPcm(older))
        run.blocked()

        val index = run.store.indexDbOrNull() as JsonFileAudioIndex
        index.checkpoints = false
        assertEquals(0, run.save(3, approved = 2))
        assertEquals(3, settings.retentionDays)
        assertFalse(file.exists())
        assertFalse(run.store.hasStoredPcm(older))
        assertThrows(IllegalStateException::class.java) { run.access.requireContent() }
        assertEquals(setOf("withdrawn"), pending)
        val reopened = Process()
        reopened.access.requireContent()
        assertTrue(pending.isEmpty())
        assertEquals(recent, reopened.store.clips().single().audioClipId())
    }

    @Test fun savingALongerPeriodDoesNotRequireSettlingTheDeletionOrDiscardingTheFile() {
        val run = Process()
        run.blocked()
        assertEquals(0, run.save(30))
        assertEquals(30, settings.retentionDays)
        run.blocked()
        assertEquals(0, run.save(0))
        assertEquals(0, settings.retentionDays)
        Process().blocked()
    }

    @Test fun coldScheduledRetentionFindsTheUnindexedFileAndRetriesOnlyAfterExpiry() {
        val keep = Process()
        assertThrows(IllegalStateException::class.java) { keep.access.pruneExpiredAudio() }
        assertArrayEquals(before, file.readBytes())
        assertEquals(setOf("withdrawn"), pending)
        val recent = keep.store.add(fresh, now)
        settings.retentionDays = 3
        val cold = Process()
        cold.access.pruneExpiredAudio()
        assertFalse(file.exists())
        assertTrue(pending.isEmpty())
        assertEquals(recent, cold.store.clips().single().audioClipId())
    }

    @Test fun approvedExpiryCanRemoveOtherOldAudioWhileTheFragmentIsStillPending() {
        val run = Process()
        run.blocked()
        val older = run.store.add(fresh, now - 12 * day)
        assertEquals(1, run.save(7))
        assertTrue(run.store.hasStoredPcm(older))
        assertEquals(0, run.save(7, approved = 1))
        assertEquals(7, settings.retentionDays)
        assertFalse(run.store.hasStoredPcm(older))
        Process().blocked()
    }

    @Test fun anUpgradeFailureStillPreventsStorageChangesAndCannotCountAsInitialized() {
        val run = Process()
        failUpgrade = true
        assertThrows(IOException::class.java) { run.access.writeCapture { fail("Unexpected checkpoint") } }
        assertThrows(IOException::class.java) { run.access.writeCapture(true) { fail("Unexpected write") } }
        assertThrows(IOException::class.java) { run.access.savedRetentionDays() }
        val queries = AudioQueries(run.store, AudioLedger(run.store), { settings.retentionDays })
        assertThrows(IOException::class.java) { run.access.retentionSettings(queries) { false } }
        assertThrows(IOException::class.java) { run.save(1, approved = 1) }
        assertThrows(IOException::class.java) { run.access.pruneExpiredAudio() }
        assertEquals(0, settings.localAudioVersion)
        assertEquals(0, settings.retentionDays)
        assertArrayEquals(before, file.readBytes())
        failUpgrade = false
        run.blocked()
        assertEquals(LOCAL_AUDIO_VERSION, settings.localAudioVersion)
    }
}
