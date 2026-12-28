package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.backup.CloudFailure
import top.jinso.tacit.backup.CloudIssue
import top.jinso.tacit.backup.PhoneBackup
import top.jinso.tacit.backup.PhoneRecordings
import top.jinso.tacit.backup.PhoneScope
import top.jinso.tacit.backup.PhoneStorage
import top.jinso.tacit.backup.RemoteBytes
import top.jinso.tacit.backup.newPhoneBackupKey
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.zip.ZipInputStream
import javax.crypto.spec.SecretKeySpec

/** A speaks into the first second of B. The rest of B includes both gaps and independent speech. */
class AudioErasureRecoveryTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 6 }, "AES") }
    private val a = "00000000-0000-0000-0000-000000000001"
    private val b = "00000000-0000-0000-0000-000000000002"
    private val start = 1_800_000_000_000L
    private val second = start + 2_000
    private val firstPcm = ShortArray(2 * SAMPLE_RATE) { 71 }
    private val secondPcm = ShortArray(3 * SAMPLE_RATE) { if (it < SAMPLE_RATE) 83 else (it % 89 + 1).toShort() }
    private fun ShortArray.decoded() = FloatArray(size) { this[it] / 32768f }
    private fun prefixOnly() = secondPcm.decoded().apply { fill(0f, SAMPLE_RATE) }
    private fun suffixOnly() = secondPcm.decoded().apply { fill(0f, 0, SAMPLE_RATE) }
    private fun open(dir: File) = jvmAudioStore(dir, key, segmentIdle = { false })

    @Test fun anInaccessiblePcmBackupCannotBeAcknowledgedAsDeleted() {
        val dir = temp.newFolder()
        val store = open(dir)
        val target = dir.resolve("$a.pcm.enc")
        val backup = File(target.path + ".bak").also { it.writeText("test fixture") }
        check(dir.setExecutable(false, false))
        try {
            assertTrue(backup.name in checkNotNull(dir.list()))
            assertFalse(backup.exists())
            assertThrows(IllegalStateException::class.java) { store.removeAtomic(target) }
        } finally { check(dir.setExecutable(true)) }
        assertTrue(backup.isFile)
        store.removeAtomic(target)
        assertFalse(backup.exists())
    }

    private fun recording(dir: File, publishA: Boolean = true, publishB: Boolean = true,
        legacy: Boolean = false): EncryptedAudioStore {
        if (legacy) open(dir).writeLegacyIndex("{}".toByteArray())
        val store = open(dir)
        assertEquals(!legacy, store.usesIndexDb())
        store.addConversation(JSONObject().put("id", "scene").put("labels", JSONObject().put("v", 1)))
        fun add(id: String, at: Long, pcm: ShortArray, from: Int, publish: Boolean) {
            store.add(pcm, at, captureRun = "run", id = id)
            val row = JSONObject().put("start", from).put("length", SAMPLE_RATE).put("speaker", "v")
            val clip = store.clip(id)!!.put("analyzed", true).put("conversation", "scene")
                .put("utterances", JSONArray().put(row))
            if (id == a) row.put("nextAudio", AudioContinuation(b, SAMPLE_RATE).json())
            else clip.put("previousAudio", AudioContinuation(a, SAMPLE_RATE).json())
            if (publish) {
                row.put("text", if (id == a) "蓝帆" else "白云")
                AudioLedger(store).persistTranscript(clip, "record-$id")
                row.remove("text")
                row.put("record", "record-$id").put("done", true)
            }
            store.save(clip)
        }
        add(a, start, firstPcm, SAMPLE_RATE, publishA)
        add(b, second, secondPcm, 3 * SAMPLE_RATE / 2, publishB)
        return store
    }

    private fun loseClip(store: EncryptedAudioStore, id: String): () -> Unit {
        val db = store.indexDbOrNull()!!
        val original = db.clips(listOf(id)).getValue(id)
        db.write(AudioIndexChange().apply { removedClips += id })
        return { db.write(AudioIndexChange().apply { clip(original) }) }
    }

    @Test fun anInterruptedClearCannotHideTheTailJournalFromSingleRecordDeletion() {
        for (pcmAlreadyGone in listOf(true, false)) {
            val dir = temp.newFolder()
            val store = recording(dir, publishB = false)
            store.dailyJournal.append(DailyBlock(second, "run", 2L * SAMPLE_RATE, "s", null, b), 0, secondPcm)
            val journal = File(dir, "daily-pending/$b.enc")
            val hold = File(journal.path + ".new").also { check(it.mkdir()) }.resolve("hold")
            hold.writeText("fixture")
            assertThrows(IllegalStateException::class.java) { store.clear() }
            // A previous version could already have removed the final file before hitting the journal.
            if (pcmAlreadyGone) File(dir, "$b.pcm.enc").delete()
            val next = open(dir)
            val fresh = next.add(firstPcm, second + 6000)
            fun remove() = next.deleteRecords(setOf("record-$a")) { it == a }
            assertThrows(IllegalStateException::class.java) { remove() }
            assertTrue(journal.isFile)
            assertEquals("record-$a", next.transcripts().single().getString("recordId"))
            check(hold.delete())
            remove()
            assertFalse(journal.exists())
            assertTrue(next.transcripts().isEmpty())
            assertTrue(next.clearPending)
            next.retryClear()
            assertFalse(next.clearPending || next.hasStoredPcm(b))
            assertArrayEquals(firstPcm.decoded(), next.pcm(fresh), 0f)
        }
    }

    @Test fun aCommittedButUnprocessedRecordingKeepsTheSamplesAfterConfirmation() {
        val dir = temp.newFolder()
        val store = open(dir)
        store.add(firstPcm, start, captureRun = "daily", id = a)
        store.add(secondPcm, second, captureRun = "daily", id = b)
        val cutoff = second + 1043
        val expected = secondPcm.decoded().apply { fill(0f, 0, 1043 * SAMPLE_RATE / 1000) }
        repeat(2) {
            assertTrue(open(dir).deleteBetween(start - 900_000, cutoff))
            val reopened = open(dir)
            assertFalse(reopened.hasStoredPcm(a))
            assertTrue("The live block still contains newer speech", reopened.hasStoredPcm(b))
            assertArrayEquals(expected, reopened.pcm(b), 0f)
            assertFalse(reopened.clip(b)!!.optBoolean("analyzed"))
        }
        // A computer cleanup keeps its existing whole-recording semantics.
        open(dir).applyExplicitCleanup(cutoff, emptySet()) { it }
        assertFalse(open(dir).hasStoredPcm(b))
    }

    @Test fun missingPublicationMetadataRejectsDeletionBeforeOtherPendingAudioIsTouched() {
        val dir = temp.newFolder()
        val source = recording(dir)
        val restore = loseClip(source, a)
        val staged = DailyBlock(start, "pending", 0, "daily", null)
        source.dailyJournal.append(staged, 0, firstPcm)
        val pending = dir.resolve("daily-pending/${staged.id}.enc")
        val before = pending.readBytes()
        var attempts = 0
        fun erase() = open(dir).deleteBetween(start, second, matchRef = { it == a }) { attempts++ }
        assertThrows(IllegalStateException::class.java) { erase() }
        assertEquals(0, attempts)
        assertArrayEquals(before, pending.readBytes())
        assertTrue(open(dir).hasStoredPcm(a))
        restore()
        assertTrue(erase())
        assertEquals(1, attempts)
        assertFalse(pending.exists())
        assertArrayEquals(suffixOnly(), open(dir).pcm(b), 0f)
    }

    @Test fun anUnreadablePartialRewriteCannotRetireOtherAudioOrPromoteAnOldBackup() {
        for (remote in listOf(false, true)) {
            val dir = temp.newFolder()
            val store = recording(dir)
            val draft = DailyBlock(start, "pending", 0, "daily", null)
            store.dailyJournal.append(draft, 0, firstPcm)
            val journal = dir.resolve("daily-pending/${draft.id}.enc")
            val original = journal.readBytes()
            val file = dir.resolve("$b.pcm.enc")
            val backup = dir.resolve("$b.pcm.enc.bak")
            val full = file.readBytes()
            assertTrue(file.renameTo(backup))
            var attempts = 0
            fun erase() {
                val disk = open(dir)
                val fence: () -> Unit = { attempts++ }
                if (remote) disk.applyExplicitCleanup(second, setOf("wire-$a"), beforeErase = fence) { "wire-$it" }
                else assertTrue(disk.deleteBetween(start, second, beforeErase = fence))
            }
            assertThrows(IllegalStateException::class.java) { erase() }
            assertEquals(0, attempts)
            assertArrayEquals(original, journal.readBytes())
            assertArrayEquals(full, backup.readBytes())
            assertFalse(file.exists())
            assertTrue(backup.renameTo(file))
            erase()
            assertEquals(1, attempts)
            assertArrayEquals(suffixOnly(), open(dir).pcm(b), 0f)
        }
    }

    @Test fun invalidContinuationCannotDiscardUnrelatedPendingSamplesBeforeADeletionStarts() {
        for (remote in listOf(false, true)) {
            val dir = temp.newFolder()
            val store = recording(dir)
            val tail = checkNotNull(store.clip(b))
            store.saveClip(tail.put("previousAudio", AudioContinuation(a, SAMPLE_RATE + 1).json()))
            val draft = DailyBlock(start, "pending", 0, "daily", null)
            store.dailyJournal.append(draft, 0, firstPcm)
            val journal = dir.resolve("daily-pending/${draft.id}.enc")
            val original = journal.readBytes()
            val queue = PendingAudioWrites()
            val gap = AudioSaveGap(start, second)
            store.saveGaps.failed(start, second)
            var fences = 0
            val fence = {
                fences++
                queue.forget(start, second)
            }
            fun erase() {
                val disk = open(dir)
                if (remote) disk.applyExplicitCleanup(second, setOf("wire-$a"), beforeErase = fence) { "wire-$it" }
                else assertTrue(disk.deleteBetween(start, second, beforeErase = fence))
            }
            assertThrows(IllegalStateException::class.java) { erase() }
            assertEquals(0, fences)
            assertFalse(queue.isForgotten(start, second))
            assertArrayEquals(original, journal.readBytes())
            assertArrayEquals(firstPcm.decoded(), open(dir).pcm(a), 0f)
            assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
            val retry = open(dir)
            retry.saveGaps.load()
            assertEquals(listOf(gap), retry.saveGaps.pending)
            retry.saveClip(tail.put("previousAudio", AudioContinuation(a, SAMPLE_RATE).json()))
            erase()
            assertEquals(1, fences)
            assertTrue(queue.isForgotten(start, second))
            assertFalse(journal.exists())
            assertArrayEquals(suffixOnly(), open(dir).pcm(b), 0f)
        }
    }

    @Test fun aRejectedSceneRewriteCannotRepublishPreparedWordsOrExpandToNewRecordings() {
        val dir = temp.newFolder()
        val source = recording(dir, publishB = false)
        AudioLedger(source).confirmConversation("scene", setOf(b))
        val clip = source.clip(b)!!.put("textPrepared", true)
        clip.getJSONArray("utterances").getJSONObject(0).put("text", "沿河的风车")
        source.save(clip)
        val db = source.indexDbOrNull()!!
        val unavailable = EncryptedAudioStore(dir, key, openIndex = { _, _, _ ->
            object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    if (b in change.clips) throw IOException("Interrupted during suffix rewrite")
                    db.write(change)
                }
            }
        }, syncDirectory = {})
        assertThrows(IOException::class.java) { unavailable.deleteConversationAudio("scene", setOf(b)) }
        val restarted = open(dir)
        assertTrue(restarted.clips().isNotEmpty())
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = error("Already analyzed")
            override fun transcribe(samples: FloatArray) = error("Discarded speech must not be recognized")
        }
        AudioProcessor(restarted, Any(), speech).drain({ true }) { error("Discarded speech must not publish") }
        assertTrue(restarted.conversationDeletePending)
        val newId = restarted.add(firstPcm, second + 3000)
        val later = restarted.clip(newId)!!.put("analyzed", true).put("conversation", "scene")
            .put("utterances", JSONArray().put(JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", "v")))
        restarted.save(later)
        repeat(2) { restarted.retryClear() }
        val verified = open(dir)
        assertFalse(verified.conversationDeletePending || verified.indexText().contains("沿河的风车"))
        assertFalse(AudioLedger(verified).isClipConfirmed(verified.clip(b)!!))
        assertArrayEquals(prefixOnly(), verified.pcm(b), 0f)
        assertArrayEquals(firstPcm.decoded(), verified.pcm(a), 0f)
        assertArrayEquals(firstPcm.decoded(), verified.pcm(newId), 0f)
        assertEquals(listOf(newId), AudioLedger(verified).listConversations().single().untranscribedClipIds)
        assertNotNull(verified.transcript("record-$a"))
    }

    @Test fun aConfirmedTailCannotBeBackedUpFromTheRetainedRecordingBeforeRetry() {
        val dir = temp.newFolder()
        recording(dir, publishA = false)
        val interrupted = jvmAudioStore(dir, key, beforeRemoveClip = {
            if (it == b) throw IOException("Stopped before scrubbing the shared prefix")
        })
        val original = interrupted.backupPcm(b, secondPcm.size)
        assertTrue(original[0] != 0.toByte())
        val selection = PhoneRecordings(Any(), interrupted, { 0 }) {}
        val retained = selection.clips.single { it.start == second }
        assertArrayEquals(original, retained.pcm())
        assertThrows(IOException::class.java) { interrupted.deleteConversationAudio("scene", setOf(a)) }
        fun blocked(action: () -> Unit) {
            assertEquals(CloudIssue.AUDIO_CLEANUP, assertThrows(CloudFailure::class.java) { action() }.issue)
        }
        blocked { retained.pcm() }
        blocked { selection.verify() }

        val restarted = jvmAudioStore(dir, key)
        for (store in listOf(interrupted, restarted)) {
            assertTrue(store.conversationDeletePending)
            assertFalse(store.exists(a))
            assertTrue(store.exists(b))
            assertArrayEquals(secondPcm.decoded(), store.inspectPcm(b), 0f)
            blocked { PhoneRecordings(Any(), store, { 0 }) {} }
            assertThrows(IllegalStateException::class.java) { store.backupPcm(b, secondPcm.size) }
        }
        restarted.retryClear()
        val done = jvmAudioStore(dir, key)
        assertFalse(done.conversationDeletePending || done.hasStoredPcm(a))
        assertArrayEquals(original.apply { fill(0, 0, 2 * SAMPLE_RATE) }, done.backupPcm(b, secondPcm.size))
    }

    @Test fun deletingUnpublishedAudioInvalidatesBytesAlreadySelectedForBackup() {
        for (action in listOf("recent", "clear", "remote", "retention")) {
            val dir = temp.newFolder()
            val store = jvmAudioStore(dir, key)
            store.add(firstPcm, start, captureRun = "daily", id = a)
            store.add(secondPcm, second, captureRun = "daily", id = b)
            val before = PhoneRecordings(Any(), store, { 0 }) {}
            val original = store.backupPcm(b, secondPcm.size)
            assertEquals(2, before.clips.size)
            before.clips.forEach { it.pcm().fill(0) }
            when (action) {
                "recent" -> assertTrue(store.deleteBetween(start, second + 1000))
                "clear" -> store.clear()
                "remote" -> store.applyExplicitCleanup(second, emptySet()) { it }
                "retention" -> store.prune(1, second + 2 * 86_400_000L)
            }
            assertEquals(CloudIssue.CHANGED, assertThrows(action, CloudFailure::class.java) { before.verify() }.issue)
            val retry = PhoneRecordings(Any(), jvmAudioStore(dir, key), { 0 }) {}
            when (action) {
                "recent" -> assertArrayEquals(original.apply { fill(0, 0, 2 * SAMPLE_RATE) }, retry.clips.single().pcm())
                "clear", "retention" -> assertTrue(retry.clips.isEmpty())
                "remote" -> assertArrayEquals(original, retry.clips.single().pcm())
            }
            retry.verify()
        }
    }

    @Test fun shorterRetentionDuringCloudLookupRejectsExpiredAudioBeforePruningEvenStarts() {
        val dir = temp.newFolder()
        val now = System.currentTimeMillis()
        val store = jvmAudioStore(dir, key)
        store.add(firstPcm, now - 2 * 86_400_000L, id = a)
        store.add(secondPcm, now - 10_000, id = b)
        val lock = Any()
        var days = 7
        val objects = mutableMapOf<String, ByteArray>()
        val storage = object : PhoneStorage {
            override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
                assertFalse(Thread.holdsLock(lock))
                if ("-pcm-" in name) days = 1
                return objects[name]?.let { RemoteBytes(it) }
            }
            override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
                assertFalse(Thread.holdsLock(lock))
                objects[name] = bytes
            }
            override fun delete(name: String, tag: String, version: String?) = error("No cleanup requested")
        }
        PhoneBackup(storage, newPhoneBackupKey()).use { backup ->
            fun save() = PhoneRecordings(lock, store, { days }) {}.let { selected ->
                backup.save(PhoneScope.All, "phone.first", { it.write(1) }, { selected.clips },
                    verify = {}, verifyAudio = selected::verify)
            }
            assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { save() }.issue)
            assertTrue(store.hasStoredPcm(a))
            assertTrue(objects.keys.none { "-pcm-" in it || it.endsWith("-index") })
            val fresh = save()
            assertEquals(1, fresh.clips)
            val output = ByteArrayOutputStream()
            backup.exportAudio(temp.root, fresh, { "phone.first" }) { output }
            ZipInputStream(output.toByteArray().inputStream()).use { zip ->
                assertTrue(zip.nextEntry.name.endsWith(".wav"))
                val wav = zip.readBytes()
                assertArrayEquals(store.backupPcm(b, secondPcm.size), wav.copyOfRange(44, wav.size))
                assertNull(zip.nextEntry)
            }
        }
    }

    @Test fun cleanupBetweenTheLastPcmReadAndPublicationRequiresAFreshBackup() {
        val dir = temp.newFolder()
        recording(dir, publishA = false)
        val lock = Any()
        var interrupt = true
        val store = jvmAudioStore(dir, key, beforeRemoveClip = {
            if (it == b && interrupt) throw IOException("Prefix still present")
        })
        val original = store.backupPcm(b, secondPcm.size)
        val objects = mutableMapOf<String, ByteArray>()
        val storage = object : PhoneStorage {
            override fun read(name: String, limit: Int, head: Boolean) = objects[name]?.let { RemoteBytes(it) }
            override fun delete(name: String, tag: String, version: String?) = error("No object cleanup")
            override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
                assertFalse(Thread.holdsLock(lock))
                if (interrupt && "-point-" in name) synchronized(lock) {
                    assertEquals(2, objects.keys.count { "-pcm-" in it })
                    assertThrows(IOException::class.java) { store.deleteConversationAudio("scene", setOf(a)) }
                    assertTrue(store.conversationDeletePending)
                    interrupt = false
                    store.retryClear()
                    assertFalse(store.conversationDeletePending)
                }
                objects[name] = bytes
            }
        }
        PhoneBackup(storage, newPhoneBackupKey()).use { backup ->
            fun save() = PhoneRecordings(lock, store, { 0 }) { assertTrue(Thread.holdsLock(lock)) }.let { audio ->
                backup.save(PhoneScope.All, "phone.same", { it.write(1) }, { audio.clips },
                    verify = {}, verifyAudio = audio::verify)
            }
            assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { save() }.issue)
            assertFalse(objects.keys.any { it.endsWith("-index") })
            val fresh = save()
            assertEquals(1, fresh.clips)
            assertEquals(listOf(fresh), backup.points())
            val output = ByteArrayOutputStream()
            backup.exportAudio(temp.root, fresh, { "phone.same" }) { output }
            ZipInputStream(output.toByteArray().inputStream()).use { zip ->
                assertTrue(zip.nextEntry.name.endsWith(".wav"))
                val wav = zip.readBytes()
                assertArrayEquals(original.apply { fill(0, 0, 2 * SAMPLE_RATE) }, wav.copyOfRange(44, wav.size))
                assertNull(zip.nextEntry)
            }
        }
    }

    @Test fun aConfirmedTailIsStillScrubbedIfTheOnlyRowIdentifyingItExpiresBeforeRetry() {
        val dir = temp.newFolder()
        val source = recording(dir, publishA = false, publishB = false)
        loseClip(source, b)
        val file = dir.resolve("$b.pcm.enc")
        assertTrue(file.setLastModified(second + 2_000))
        val interrupted = EncryptedAudioStore(dir, key, beforeRemoveClip = {
            if (it == b) throw IOException("Stopped before scrubbing the shared prefix")
        }, openIndex = { file, _, _ -> JsonFileAudioIndex(file) }, syncDirectory = {})
        assertThrows(IOException::class.java) { interrupted.deleteConversationAudio("scene", setOf(a)) }
        val reopened = open(dir)
        assertTrue(reopened.conversationDeletePending)
        assertArrayEquals(secondPcm.decoded(), reopened.pcm(b), 0f)
        reopened.prune(1, start + 86_401_000L)
        assertNull(reopened.clip(a))
        val next = open(dir)
        repeat(2) { next.retryClear() }
        val done = open(dir)
        assertFalse(done.conversationDeletePending || done.hasStoredPcm(a))
        assertArrayEquals(suffixOnly(), done.pcm(b), 0f)
    }

    @Test fun aContinuationWithOnlyItsDraftLeftIsScrubbedBeforeAcknowledgement() =
        recoverSharedDraft(restartFirst = false)

    @Test fun restartingBeforeRetryCannotMakeARecoveredContinuationImpossibleToDelete() =
        recoverSharedDraft(restartFirst = true)

    @Test fun aSecondInterruptionPreservesOnlyTheCheckedSuffixAndReportsOnlyTheLostEnd() =
        recoverSharedDraft(restartFirst = true, short = true)

    @Test fun retryingAnOldCleanupCannotRetireTheOnlyCopyOfAnUnselectedSentence() =
        recoverSharedDraft(restartFirst = false, cleanupFirst = true)

    private fun recoverSharedDraft(restartFirst: Boolean, short: Boolean = false, cleanupFirst: Boolean = false) {
        val dir = temp.newFolder()
        val store = recording(dir, publishA = false, publishB = false)
        store.addConversation(JSONObject().put("id", "separate"))
        store.save(store.clip(a)!!.put("dailySession", "s"))
        store.save(store.clip(b)!!.put("dailySession", "s").put("conversation", "separate"))
        val draft = if (short) secondPcm.copyOf(2 * SAMPLE_RATE) else secondPcm
        store.dailyJournal.append(DailyBlock(second, "run", 2L * SAMPLE_RATE, "s", null, b), 0, draft)
        val hold = dir.resolve("daily-pending/$b.enc.new").also { check(it.mkdir()) }.resolve("hold")
        hold.writeText("fixture")
        if (cleanupFirst) {
            store.dailyJournal.retire(b)
            assertTrue(store.dailyJournal.cleanupPending)
        }
        assertThrows(IllegalStateException::class.java) { store.deleteConversationAudio("scene", setOf(a)) }
        assertTrue(store.conversationDeletePending)
        check(hold.delete() && dir.resolve("$b.pcm.enc").delete())
        store.reconcileFiles()
        if (cleanupFirst) {
            store.dailyJournal.retryCleanup()
            assertTrue(store.recoverDailyAudio(0, second + 3000) { AudioStage.QUEUE })
            assertTrue(dir.resolve("daily-pending/$b.enc").isFile)
        }
        val retry = if (restartFirst) open(dir).also {
            assertTrue(it.recoverDailyAudio(0, second + 3000) { AudioStage.QUEUE })
        } else store
        if (short) {
            val interrupted = EncryptedAudioStore(dir, key, beforeRemoveClip = {
                if (it == b) throw IOException("Second interruption during scrub")
            }, openIndex = { file, _, _ -> JsonFileAudioIndex(file) }, syncDirectory = {})
            assertThrows(IOException::class.java) { interrupted.retryClear() }
            open(dir).retryClear()
        } else retry.retryClear()
        val done = open(dir)
        assertTrue(done.recoverDailyAudio(0, second + 3000) { AudioStage.QUEUE })
        assertFalse(done.conversationDeletePending || done.hasStoredPcm(a))
        assertArrayEquals(suffixOnly().apply { if (short) fill(0f, 2 * SAMPLE_RATE) }, done.pcm(b), 0f)
        done.saveGaps.load()
        assertEquals(if (short) listOf(AudioSaveGap(second + 2000, second + 3000)) else emptyList(), done.saveGaps.pending)
        assertFalse(dir.resolve("daily-pending/$b.enc").exists())
    }

    @Test fun deletingTheNextClipCannotWithdrawAPreparedSentenceThatUsesItsPrefix() =
        keepPreparedSentence(loseFinalCopy = false)

    @Test fun deletingTheNextClipKeepsThePreviousSentenceEvenWhenOnlyAShortDraftSurvives() =
        keepPreparedSentence(loseFinalCopy = true)

    @Test fun aLegacyReloadKeepsTheOwnersCursorUntilTheOnlyDraftHasBeenRepaired() =
        keepPreparedSentence(loseFinalCopy = true, legacy = true)

    private fun keepPreparedSentence(loseFinalCopy: Boolean, legacy: Boolean = false) {
        val dir = temp.newFolder()
        val store = recording(dir, publishA = false, publishB = false, legacy = legacy)
        val failed = store.clip(b)!!.put("analyzed", false).put(AUDIO_FAILURES, 3).put("utterances", JSONArray())
        failed.remove("conversation")
        store.save(failed)
        AudioLedger(store).confirmConversation("scene", setOf(a))
        val first = store.clip(a)!!.put("textPrepared", true)
        first.getJSONArray("utterances").getJSONObject(0).put("text", "下周看海。")
        store.save(first)
        if (loseFinalCopy) {
            store.dailyJournal.append(DailyBlock(second, "run", 2L * SAMPLE_RATE, "s", null, b), 0,
                secondPcm.copyOf(2 * SAMPLE_RATE))
        }
        val hold = dir.resolve("daily-pending/$b.enc.new").also { check(it.mkdirs()) }.resolve("hold")
        hold.writeText("fixture")
        assertThrows(IllegalStateException::class.java) { store.deleteConversationAudio(b, setOf(b)) }
        assertTrue(store.conversationDeletePending)
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray): List<VoiceSegment> = error("already analyzed")
            override fun transcribe(samples: FloatArray): String = error("already prepared")
        }
        val received = mutableListOf<AudioPublication>()
        fun drain() = AudioProcessor(open(dir), Any(), speech).drain({ true }) { received += it; "record-${it.clipId}" }
        drain()
        assertTrue(received.isEmpty())
        assertTrue(open(dir).clip(a)!!.getJSONArray("utterances").getJSONObject(0).has("text"))
        check(hold.delete())
        if (loseFinalCopy) {
            check(dir.resolve("$b.pcm.enc").delete())
            val restarted = open(dir)
            assertTrue(restarted.recoverDailyAudio(0, second + 3000) { AudioStage.QUEUE })
            restarted.reconcileFiles()
        }
        open(dir).retryClear()
        repeat(2) { drain() }
        assertEquals(a, received.single().clipId)
        assertTrue(received.single().body.contains("下周看海。"))
        assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
        assertTrue(open(dir).saveGaps.apply { load() }.pending.isEmpty())
    }

    @Test fun anInterruptedCommitForAFailedAnalysisRetainsOnlyThePreviousCallsPrefix() {
        val dir = temp.newFolder()
        val source = recording(dir, publishB = false)
        val failed = source.clip(b)!!.put("analyzed", false).put(AUDIO_FAILURES, 3).put("utterances", JSONArray())
        failed.remove("conversation")
        source.save(failed)
        assertEquals(listOf(b), AudioLedger(source).listConversations().single { it.id == b }.untranscribedClipIds)
        val db = checkNotNull(source.indexDbOrNull())
        val lost = EncryptedAudioStore(dir, key, openIndex = { _, _, _ -> object : AudioIndexDb by db {
            override fun write(change: AudioIndexChange) {
                db.write(change)
                if (b in change.clips) throw IOException("Index committed, response lost")
            }
        } }, syncDirectory = {})
        assertThrows(IOException::class.java) { lost.deleteConversationAudio(b, setOf(b)) }
        val next = open(dir)
        assertTrue(next.conversationDeletePending)
        repeat(2) { next.retryClear() }
        val done = open(dir)
        assertFalse(done.conversationDeletePending)
        assertArrayEquals(firstPcm.decoded(), done.pcm(a), 0f)
        assertArrayEquals(prefixOnly(), done.pcm(b), 0f)
        assertNotNull(done.transcript("record-$a"))
    }

    @Test fun aQuietOrReassignedClipHasNotBecomeThePrecedingTranscript() {
        for (reassigned in listOf(false, true)) {
            val store = recording(temp.newFolder(), publishB = false)
            val originallyVisible = AudioLedger(store).listConversations().single().untranscribedClipIds.toSet()
            assertEquals(setOf(b), originallyVisible)
            val clip = store.clip(b)!!
            if (reassigned) clip.put("conversation", "other")
            else {
                clip.getJSONArray("utterances").getJSONObject(0).put("done", true)
                clip.put("emptyDailyText", true)
            }
            store.save(clip)
            assertEquals(DeleteConversationAudioResult.CHANGED, store.deleteConversationAudio("scene", originallyVisible))
            assertArrayEquals(secondPcm.decoded(), store.pcm(b), 0f)
            assertFalse(store.conversationDeletePending)
        }
    }

    @Test fun deletingFromHistoryAfterARejectedIndexWriteErasesThePreparedSpeechBeforeRetry() {
        for (target in listOf(a, b)) {
            val dir = temp.newFolder()
            val initial = recording(dir, publishA = target != a, publishB = target != b)
            AudioLedger(initial).confirmConversation("scene", setOf(target))
            val index = initial.indexDbOrNull()!!
            val received = mutableListOf<AudioPublication>()
            val record = "record-$target"
            var attempted = false
            val failing = EncryptedAudioStore(dir, key, openIndex = { _, _, _ ->
                object : AudioIndexDb by index {
                    override fun write(change: AudioIndexChange) {
                        if (record in change.transcripts) attempted = true
                        if (attempted) throw IOException("Disk full after History accepted the publication")
                        index.write(change)
                    }
                }
            }, syncDirectory = {})
            val speech = object : SpeechEngine {
                override fun segments(pcm: FloatArray) = error("Already analyzed")
                override fun transcribe(samples: FloatArray) = "海边的纸风筝"
            }
            assertThrows(IOException::class.java) {
                AudioProcessor(failing, Any(), speech).drain({ true }) { received += it; record }
            }
            assertTrue(attempted)
            assertEquals(target, received.single().clipId)
            val reopened = open(dir)
            val clip = reopened.clip(target)!!
            assertTrue(clip.getBoolean("textPrepared"))
            assertFalse(clip.getJSONArray("utterances").getJSONObject(0).has("record"))
            assertNull(reopened.transcript(record))
            assertTrue(reopened.indexText().contains("海边的纸风筝"))
            val deletion = AudioRecordDeletion(record, "wire-${received.single().clipId}")
            reopened.deleteRecord(deletion) { "wire-$it" }
            val done = open(dir)
            assertFalse(done.indexText().contains("海边的纸风筝"))
            if (target == a) assertFalse(done.hasStoredPcm(a)) else assertArrayEquals(firstPcm.decoded(), done.pcm(a), 0f)
            assertArrayEquals(if (target == a) suffixOnly() else prefixOnly(), done.pcm(b), 0f)
            assertNotNull(done.transcript("record-${if (target == a) b else a}"))
            AudioProcessor(done, Any(), speech).drain({ true }) { error("Deleted speech must not republish") }
        }
    }

    @Test fun unreadableLegacyDraftCannotConfirmErasureBySourceAlone() {
        val dir = temp.newFolder()
        val source = recording(dir, publishB = false, legacy = true)
        val draft = source.clip(b)!!.put("textPrepared", true)
        draft.getJSONArray("utterances").getJSONObject(0).put("text", "雾里花灯")
        source.saveClip(draft)
        val meta = dir.resolve("$b$META")
        val saved = meta.readBytes()
        meta.writeBytes(byteArrayOf(2))
        val damaged = open(dir)
        assertNull(damaged.clip(b))
        assertTrue(damaged.hasStoredPcm(b))
        val deletion = AudioRecordDeletion("record-$b", "wire-$b")
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecord(deletion) { "wire-$it" } }
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecords(setOf(deletion.id)) { it == b } }
        assertThrows(IllegalStateException::class.java) { damaged.applyExplicitCleanup(null, setOf("wire-$b")) { "wire-$it" } }
        damaged.deleteRecord(AudioRecordDeletion("other", "wire-missing")) { "wire-$it" }
        assertArrayEquals(secondPcm.decoded(), damaged.pcm(b), 0f)
        meta.writeBytes(saved)
        open(dir).deleteRecord(deletion) { "wire-$it" }
        val reopened = open(dir)
        assertArrayEquals(prefixOnly(), reopened.pcm(b), 0f)
        assertNotNull(reopened.transcript("record-$a"))
    }

    @Test fun aKnownSourceWithOnlyUnindexedSamplesCannotBeAcknowledgedOrDroppedFromTheQueue() {
        val dir = temp.newFolder()
        val source = recording(dir)
        val index = dir.resolve(AUDIO_INDEX_DB)
        source.indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        val saved = index.readBytes()
        assertTrue(index.delete())
        val damaged = open(dir)
        val deletion = AudioRecordDeletion("record-$b", "wire-$b")
        assertTrue(damaged.clips().isEmpty() && damaged.transcripts().isEmpty())
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecord(deletion) { "wire-$it" } }
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecords(setOf(deletion.id)) { it == b } }
        assertThrows(IllegalStateException::class.java) { damaged.applyExplicitCleanup(null, setOf("wire-$b")) { "wire-$it" } }
        damaged.deleteRecord(AudioRecordDeletion("unrelated", "wire-absent")) { "wire-$it" }
        assertArrayEquals(secondPcm.decoded(), damaged.pcm(b), 0f)
        damaged.indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        index.writeBytes(saved)
        open(dir).deleteRecord(deletion) { "wire-$it" }
        assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
        assertNotNull(open(dir).transcript("record-$a"))
    }

    @Test fun fileTimeCleanupPreservesExactlyThePublishedPrefixAndTheOriginalRetentionTime() {
        for (legacy in listOf(false, true)) {
            val dir = temp.newFolder()
            val store = recording(dir, publishB = false, legacy = legacy)
            val pcm = dir.resolve("$b.pcm.enc")
            val meta = dir.resolve("$b$META")
            if (legacy) meta.writeBytes(byteArrayOf(2)) else loseClip(store, b)
            val modified = second + 2_000
            assertTrue(pcm.setLastModified(if (legacy) start else modified))
            if (legacy) assertTrue(meta.setLastModified(modified))
            assertNull(open(dir).clip(b))
            assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
            repeat(2) {
                assertTrue(open(dir).deleteBetween(modified, modified + 1))
                val reopened = open(dir)
                assertArrayEquals(firstPcm.decoded(), reopened.pcm(a), 0f)
                assertArrayEquals(prefixOnly(), reopened.pcm(b), 0f)
                assertNotNull(reopened.transcript("record-$a"))
                assertEquals(listOf(start, modified), reopened.retentionTimes().sorted())
            }
        }
    }

    @Test fun fileTimeCleanupCannotDiscardAnUnpublishedPrefixEither() {
        val dir = temp.newFolder()
        loseClip(recording(dir, publishA = false, publishB = false), b)
        assertTrue(dir.resolve("$b.pcm.enc").setLastModified(second + 2_000))
        assertTrue(open(dir).deleteBetween(second + 1_000, second + 3_000))
        val reopened = open(dir)
        assertArrayEquals(prefixOnly(), reopened.pcm(b), 0f)
        assertArrayEquals(firstPcm.decoded(), reopened.pcm(a), 0f)
    }

    @Test fun aFailedDirectorySyncCannotMoveAnUnindexedSuffixOutOfTheRetryWindow() {
        val dir = temp.newFolder()
        loseClip(recording(dir, publishB = false), b)
        val modified = second + 2_000
        val pcm = dir.resolve("$b.pcm.enc")
        assertTrue(pcm.setLastModified(modified))
        val interrupted = EncryptedAudioStore(dir, key, openIndex = { file, _, _ -> JsonFileAudioIndex(file) },
            syncDirectory = { throw IOException("Interrupted after rename") })
        assertThrows(IOException::class.java) { interrupted.deleteBetween(modified, modified + 1) }
        assertEquals(modified, pcm.lastModified())
        assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
        assertTrue(open(dir).deleteBetween(modified, modified + 1))
        assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
        open(dir).apply {
            sweep()
            prune(1, modified + 86_400_001)
        }
        assertFalse(pcm.exists())
    }

    @Test fun fileTimeAloneCannotAuthorizeRemovalOfUnindexedPublishedSpeechOrClaimSuccess() {
        val dir = temp.newFolder()
        val restore = loseClip(recording(dir), b)
        val modified = second + 8_000
        assertTrue(dir.resolve("$b.pcm.enc").setLastModified(modified))
        assertThrows(IllegalStateException::class.java) { open(dir).deleteBetween(modified, modified + 1) }
        assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
        restore()
        assertTrue(open(dir).deleteBetween(modified, modified + 1))
        assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
    }

    @Test fun aCursorPointingAtAnUnindexedUnpublishedOwnerRequiresRecoveryBeforeDroppingTheFile() {
        val dir = temp.newFolder()
        val restore = loseClip(recording(dir, publishA = false), a)
        assertNull(open(dir).clip(a))
        assertTrue(open(dir).hasStoredPcm(a))
        assertThrows(IllegalStateException::class.java) { open(dir).deleteRecord("record-$b") }
        assertNotNull(open(dir).transcript("record-$b"))
        assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
        restore()
        open(dir).deleteRecord("record-$b")
        assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
    }

    @Test fun aWindowInsideAnUnknownPrefixCannotErasePartOfAnUnindexedOwnersSentence() {
        val dir = temp.newFolder()
        val restore = loseClip(recording(dir, publishA = false), a)
        assertThrows(IllegalStateException::class.java) { open(dir).deleteBetween(second + 100, second + 200) }
        assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
        restore()
        assertTrue(open(dir).deleteBetween(second + 100, second + 200))
        assertFalse(open(dir).hasStoredPcm(a))
        assertArrayEquals(suffixOnly(), open(dir).pcm(b), 0f)
    }

    @Test fun aShorterIndexCannotLeaveTheFinalSamplesOfADeletedRecordBehind() {
        val dir = temp.newFolder()
        val store = recording(dir)
        val damaged = store.clip(b)!!.put("samples", 5 * SAMPLE_RATE / 2)
        store.saveClip(damaged)
        assertThrows(IllegalStateException::class.java) { open(dir).deleteRecord("record-$b") }
        assertNotNull(open(dir).transcript("record-$b"))
        assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
        open(dir).saveClip(damaged.put("samples", secondPcm.size))
        open(dir).deleteRecord("record-$b")
        assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
    }

    @Test fun backupChecksEitherDirectionOfTheTailAfterTheSourceFileExpires() {
        for (forward in listOf(true, false)) {
            val dir = temp.newFolder()
            val store = recording(dir, publishA = forward)
            store.prune(1, second + 86_400_000)
            assertFalse(store.hasStoredPcm(a))
            if (forward) store.saveClip(store.clip(b)!!.also { it.remove("previousAudio") })
            else assertNull(store.transcript("record-$a"))
            val reopened = open(dir)
            assertTrue(reopened.hasRemoteSpeech(setOf("wire-$a")) { "wire-$it" })
            assertFalse(reopened.hasRemoteSpeech(setOf("other")) { "wire-$it" })
            assertArrayEquals(secondPcm.decoded(), reopened.pcm(b), 0f)
        }
    }

    @Test fun anExpiredOwnerWithConflictingOrAbsentCursorCannotBeAcknowledgedBeforeItsTailIsGone() {
        for (cursor in listOf(null, AudioContinuation(a, SAMPLE_RATE + 1), AudioContinuation(b, SAMPLE_RATE))) {
            val dir = temp.newFolder()
            val store = recording(dir)
            store.prune(1, second + 86_400_000)
            val next = store.clip(b)!!
            next.put("previousAudio", cursor?.json())
            store.saveClip(next)
            assertFalse(open(dir).hasStoredPcm(a))
            assertThrows(IllegalStateException::class.java) { open(dir).deleteRecord("record-$a") }
            assertNotNull(open(dir).transcript("record-$a"))
            assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
            open(dir).saveClip(next.put("previousAudio", AudioContinuation(a, SAMPLE_RATE).json()))
            open(dir).deleteRecord("record-$a")
            val reopened = open(dir)
            assertNull(reopened.transcript("record-$a"))
            assertNotNull(reopened.transcript("record-$b"))
            assertArrayEquals(suffixOnly(), reopened.pcm(b), 0f)
        }
    }

    @Test fun aSavedTranscriptStillOwnsTheSuffixWhenItsLiveRowsAreMissing() {
        val dir = temp.newFolder()
        val store = recording(dir)
        store.prune(1, second + 86_400_000)
        store.saveClip(store.clip(b)!!.put("utterances", JSONArray()))
        assertNotNull(open(dir).transcript("record-$b"))
        repeat(2) {
            open(dir).deleteRecord("record-$a") { it == a }
            val reopened = open(dir)
            assertNull(reopened.transcript("record-$a"))
            assertNotNull(reopened.transcript("record-$b"))
            assertArrayEquals(suffixOnly(), reopened.pcm(b), 0f)
        }
    }

    @Test fun aWindowInsideTheSavedTailErasesOnlyItsOwnerEvenWhenBothClipsLostTheirLiveRows() {
        for (expired in listOf(true, false)) {
            val dir = temp.newFolder()
            val store = recording(dir)
            if (expired) store.prune(1, second + 86_400_000)
            else store.saveClip(store.clip(a)!!.put("utterances", JSONArray()))
            store.saveClip(store.clip(b)!!.put("utterances", JSONArray()))
            assertEquals(!expired, open(dir).hasStoredPcm(a))
            repeat(2) {
                assertTrue(open(dir).deleteBetween(second + 100, second + 200))
                assertNull(open(dir).transcript("record-$a"))
                assertFalse(open(dir).hasStoredPcm(a))
                assertNotNull(open(dir).transcript("record-$b"))
                assertArrayEquals(suffixOnly(), open(dir).pcm(b), 0f)
            }
        }
    }

    @Test fun recoveryDoesNotDiscardTheTailOfAnUnindexedOwnerInAnUnavailableBackup() {
        val dir = temp.newFolder()
        val store = recording(dir, publishA = false)
        store.deleteRecord("record-$b")
        val restore = loseClip(store, a)
        val main = dir.resolve("$a.pcm.enc")
        val backup = dir.resolve("$a.pcm.enc.bak")
        assertTrue(main.renameTo(backup))
        val reopened = open(dir)
        assertTrue(reopened.hasStoredPcm(a))
        assertFalse(reopened.exists(a))
        val engine = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = error("No analysis expected")
            override fun transcribe(samples: FloatArray) = error("No transcription expected")
        }
        AudioProcessor(reopened, Any(), engine).drain({ true }) { error("No publication expected") }
        assertTrue(backup.isFile)
        assertFalse(main.exists())
        restore()
        assertTrue(backup.renameTo(main))
        val recovered = open(dir)
        assertArrayEquals(firstPcm.decoded(), recovered.pcm(a), 0f)
        assertArrayEquals(prefixOnly(), recovered.pcm(b), 0f)
    }

    @Test fun subsequentAnalysisCannotDiscardPublishedSpeechThatLostItsLiveRows() {
        val engine = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = error("Already analyzed")
            override fun transcribe(samples: FloatArray) = error("Already published")
        }
        for (kept in listOf(b, a)) {
            val dir = temp.newFolder()
            val store = recording(dir)
            store.saveClip(store.clip(kept)!!.put("utterances", JSONArray()))
            val removed = if (kept == a) b else a
            val expected = if (kept == a) prefixOnly() else suffixOnly()
            open(dir).deleteRecord("record-$removed")
            assertArrayEquals(expected, open(dir).pcm(b), 0f)
            AudioProcessor(open(dir), Any(), engine).drain({ true }) { error("No new publication") }
            val reopened = open(dir)
            assertArrayEquals(expected, reopened.pcm(b), 0f)
            assertNotNull(reopened.transcript("record-$kept"))
            assertTrue(reopened.hasStoredPcm(kept))
            reopened.deleteRecord("record-$kept")
            assertFalse(open(dir).hasStoredPcm(b))
        }
    }

    @Test fun aMissingIndexDoesNotAuthorizeScrubbingAcrossSavedNeighboringSpeech() {
        for (removed in listOf(a, b)) {
            val dir = temp.newFolder()
            val store = recording(dir)
            val db = store.indexDbOrNull()!!
            val saved = store.transcript("record-$b")!!
            val original = TranscriptRow(saved)
            saved.getJSONArray("utterances").getJSONObject(0).put("start", SAMPLE_RATE - 1)
            db.write(AudioIndexChange().apply { transcript(TranscriptRow(saved)) })
            if (removed == a) loseClip(store, b) else store.saveClip(store.clip(b)!!.put("utterances", JSONArray()))
            assertThrows(IllegalStateException::class.java) { open(dir).deleteRecord("record-$removed") }
            assertNotNull(open(dir).transcript("record-$removed"))
            assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
            db.write(AudioIndexChange().apply { transcript(original) })
            open(dir).deleteRecord("record-$removed")
            assertArrayEquals(if (removed == a) suffixOnly() else prefixOnly(), open(dir).pcm(b), 0f)
        }
    }

    @Test fun aCursorFromAnotherRunCannotAuthorizeScrubbingTheNextRecording() {
        val dir = temp.newFolder()
        val store = recording(dir)
        val next = store.clip(b)!!.put("captureRun", "unrelated")
        store.saveClip(next)
        assertThrows(IllegalStateException::class.java) { open(dir).deleteRecord("record-$a") }
        assertArrayEquals(secondPcm.decoded(), open(dir).pcm(b), 0f)
        assertNotNull(open(dir).transcript("record-$a"))
        open(dir).saveClip(next.put("captureRun", "run"))
        open(dir).deleteRecord("record-$a")
        assertArrayEquals(suffixOnly(), open(dir).pcm(b), 0f)
    }

    @Test fun aLostPublicationHeadCannotTurnAnOlderRecordIntoADraftOnlyFileOnReplay() {
        val dir = temp.newFolder()
        val store = recording(dir, publishA = false, legacy = true)
        val owner = store.clip(a)!!
        owner.getJSONArray("utterances").getJSONObject(0).putOwnText("蓝帆", withTail = true)
        store.saveClip(owner)
        store.erase(emptySet(), { false }, { it.getString("recordId") == "record-$b" })
        assertEquals("record-$b", open(dir).clip(b)!!.getJSONArray("utterances").getJSONObject(0).getString("record"))
        repeat(2) {
            open(dir).applyExplicitCleanup(null, setOf("wire-$b")) { "wire-$it" }
            assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
        }
    }

    @Test fun repeatedSourceCleanupKeepsThePreviousUnpublishedSentenceAfterDeletingThePublishedNeighbor() {
        for (localFirst in listOf(true, false)) for (legacy in listOf(false, true)) {
            val dir = temp.newFolder()
            val store = recording(dir, publishA = false, legacy = legacy)
            val owner = store.clip(a)!!
            owner.getJSONArray("utterances").getJSONObject(0).putOwnText("蓝帆", withTail = true)
            store.saveClip(owner)
            if (localFirst) {
                store.deleteRecord("record-$b")
                assertArrayEquals(prefixOnly(), open(dir).pcm(b), 0f)
            }
            repeat(2) {
                open(dir).applyExplicitCleanup(null, setOf("wire-$b")) { "wire-$it" }
                val reopened = open(dir)
                assertNull(reopened.transcript("record-$b"))
                assertArrayEquals(prefixOnly(), reopened.pcm(b), 0f)
                assertArrayEquals(firstPcm.decoded(), reopened.pcm(a), 0f)
                assertNotNull(reopened.clip(b)!!.continuationOwner(reopened.clips().associateBy { it.audioClipId() }))
                assertEquals("蓝帆", reopened.clip(a)!!.getJSONArray("utterances").getJSONObject(0).ownText())
            }
            open(dir).applyExplicitCleanup(null, setOf("scene")) { "wire-$it" }
            assertFalse(open(dir).hasStoredPcm(a))
            assertFalse(open(dir).hasStoredPcm(b))
        }
    }
}
