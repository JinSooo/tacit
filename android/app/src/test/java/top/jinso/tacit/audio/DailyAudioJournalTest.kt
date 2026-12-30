package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executor
import javax.crypto.spec.SecretKeySpec

class DailyAudioJournalTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 6 }, "AES") }
    private fun open() = jvmAudioStore(temp.root, key)
    private val disk by lazy { open() }
    private val queue = PendingAudioWrites()
    private val block = DailyBlock(1_800_000_000_000L, "run", 30L * SAMPLE_RATE, "session", "scope",
        captureStamp = "fixture")
    private val pcm = ShortArray(6 * SAMPLE_RATE) { (it % 30011 + 1).toShort() }
    private val file get() = temp.root.resolve("daily-pending/${block.id}.enc")

    private fun append(second: Int) {
        val offset = second * SAMPLE_RATE
        val end = offset + SAMPLE_RATE
        disk.dailyJournal.appendRetained(block, offset, pcm.copyOfRange(offset, end), queue.samplesToSkip(block.start, end))
    }

    @Test fun restartRecoversTheCheckedShortFirstBlockOnceWithoutTheUncheckedSuffix() {
        val buffer = DailyAudioBuffer({}, { _, _, _, _, _ -> error("No stop before restart") }, {},
            protect = { samples, count, start, run, frame ->
                disk.dailyJournal.append(block.copy(start = start, run = run, firstFrame = frame), 0, samples.copyOf(count))
            })
        buffer.append(pcm, 6_400, block.start + 400)
        buffer.checkpoint()
        buffer.append(ShortArray(1_600) { -1 }, 1_600, block.start + 500)
        val draft = file.readBytes()
        repeat(2) { attempt ->
            // A second restart can see the same journal if the index committed before cleanup.
            if (attempt == 1) file.writeBytes(draft)
            val next = open()
            assertTrue(next.recoverDailyAudio(0, block.start + 1_000) { AudioStage.QUEUE })
            val clip = next.clips().single()
            assertEquals(block.id, clip.audioClipId())
            assertEquals(block.start, clip.getLong("start"))
            assertEquals(0L, clip.getLong("cutFirst"))
            assertTrue(clip.reviewQuietReplies())
            assertFalse(clip.getBoolean("analyzed"))
            assertArrayEquals(FloatArray(6_400) { pcm[it] / 32768f }, next.pcm(block.id), 0f)
            assertFalse(file.exists())
        }

        // A whole-block reply is available for review without entering speaker matching or ASR.
        val restored = open()
        val speech = object : SpeechEngine {
            override fun detector() = SampleSpeechDetector()
            override fun segments(pcm: FloatArray): List<VoiceSegment> = error("Expected streaming analysis")
            override fun embedding(samples: FloatArray): FloatArray = throw AssertionError("Unexpected voiceprint")
            override fun quietReplies(samples: FloatArray, occupied: List<IntRange>) = listOf(samples.indices)
            override fun transcribe(samples: FloatArray): String = throw AssertionError("Unconfirmed reply")
        }
        AudioProcessor(restored, Any(), speech).drain({ true }) { throw AssertionError("Unexpected publication") }
        val row = AudioLedger(restored).listConversations().single()
        assertTrue(row.untranscribedInfo?.hasQuietReplies == true)
        assertFalse(row.userConfirmed || row.transcribePending)
        assertTrue(restored.speakers().isEmpty() && restored.transcripts().isEmpty())
    }

    @Test fun onlyNewFirstBlocksUseTheTaggingMinimumOnRestart() {
        fun stage(size: Int, review: Boolean, frame: Long = 0L): String {
            val draft = DailyBlock(block.start, "run-$size-$review", frame, block.session, null, reviewQuietReplies = review)
            disk.dailyJournal.append(draft, 0, pcm.copyOf(size))
            return draft.id
        }
        stage(2_479, review = true)
        stage(6_400, review = false)
        stage(7_999, review = false)
        val expected = mapOf(
            stage(2_480, review = true) to true,
            stage(8_000, review = false) to false,
            stage(1_600, review = false, frame = block.firstFrame) to false,
        )
        val next = open()
        assertTrue(next.recoverDailyAudio(0, block.start + 1_000) { AudioStage.QUEUE })
        assertEquals(expected, next.clips().associate { it.audioClipId() to it.reviewQuietReplies() })
        assertFalse(next.dailyJournal.hasResidualFiles())
    }

    private fun erase(ms: Int, from: Long = block.start - 900_000): Boolean {
        val until = block.start + ms
        return disk.deleteBetween(from, until) { queue.forget(from, until) }
    }

    private fun failReplacement(ms: Int) {
        val original = file.readBytes()
        check(File(file.path + ".new").mkdir())
        assertThrows(IOException::class.java) { erase(ms) }
        assertArrayEquals(original, file.readBytes())
    }

    private fun assertRecovered(ms: Int, seconds: Int) {
        val skip = ms * SAMPLE_RATE / 1000
        repeat(2) {
            val next = open()
            assertTrue(next.recoverDailyAudio(0, block.start + 10_000) { AudioStage.QUEUE })
            val clip = next.clips().single()
            assertEquals(block.id, clip.audioClipId())
            assertEquals(block.start + ms, clip.getLong("start"))
            assertEquals(block.firstFrame + skip, clip.getLong("cutFirst"))
            assertEquals(block.run, clip.getString("captureRun"))
            assertEquals(block.session, clip.getString("dailySession"))
            assertEquals(block.captureStamp, clip.getString(CAPTURE_DURING_ERASURE))
            assertArrayEquals(FloatArray(seconds * SAMPLE_RATE - skip) { pcm[it + skip] / 32768f }, next.pcm(block.id), 0f)
            assertFalse(file.exists())
        }
    }

    @Test fun failedReplacementKeepsLaterCheckpointsReadableUntilTheNextDeletionAndRestart() {
        append(0)
        append(1)
        failReplacement(1000)
        assertEquals(SAMPLE_RATE, queue.samplesToSkip(block.start, pcm.size))
        append(2)
        append(3)
        val checked = mutableListOf<Pair<Long, Int>>()
        disk.dailyJournal.forEachBlock { _, start, count -> checked += start to count }
        assertEquals(listOf(block.start to 4 * SAMPLE_RATE), checked)
        assertTrue(erase(3500))
        append(4)
        assertRecovered(3500, 5)
    }

    @Test fun adjacentDeletionsKeepNewSpeechEvenWhenThePreviousCutFailed() {
        append(0)
        append(1)
        assertTrue(erase(517))
        failReplacement(1713)
        append(2)
        append(3)
        assertTrue(erase(3361, block.start + 1713))
        assertTrue(file.isFile)
        append(4)
        assertTrue(erase(3361, block.start + 1713))
        append(5)
        assertRecovered(3361, 6)
    }

    @Test fun aMissedUnlinkDoesNotPoisonTheFirstCheckpointAcrossTheDeletionBoundary() {
        append(0)
        // A non-empty staging directory stops removal before the original checkpoint is unlinked.
        val obstruction = File(file.path + ".new").also { check(it.mkdir()) }.resolve("hold")
        obstruction.writeText("fixture")
        assertThrows(IllegalStateException::class.java) { erase(1500) }
        check(obstruction.delete() && obstruction.parentFile!!.delete())
        append(1)
        append(2)
        assertTrue(erase(1500))
        append(3)
        assertRecovered(1500, 4)
    }

    @Test fun aMissedUnlinkAtAnExactCheckpointDoesNotRestoreThePrecedingSecond() {
        append(0)
        val obstruction = File(file.path + ".new").also { check(it.mkdir()) }.resolve("hold")
        obstruction.writeText("fixture")
        assertThrows(IllegalStateException::class.java) { erase(1000) }
        check(obstruction.delete() && obstruction.parentFile!!.delete())
        append(1)
        append(2)
        assertRecovered(1000, 3)
    }

    @Test fun aPersistentStagingFailureCannotTakeDownTheOrdinaryStopSave() {
        append(0)
        val hold = File(file.path + ".new").also { check(it.mkdir()) }.resolve("hold")
        hold.writeText("fixture")
        assertThrows(IllegalStateException::class.java) { erase(1500) }
        assertThrows(IOException::class.java) { append(1) }
        val stop = File(file.path + ".stop").also { check(it.mkdir()) }.resolve("hold")
        stop.writeText("fixture")
        val skip = queue.samplesToSkip(block.start, 3 * SAMPLE_RATE)
        val retained = pcm.copyOfRange(skip, 3 * SAMPLE_RATE)
        disk.add(retained, block.start + 1500, block.scope, block.run, id = block.id,
            firstFrame = block.firstFrame + skip, dailySession = block.session, captureStamp = block.captureStamp)
        assertArrayEquals(FloatArray(retained.size) { retained[it] / 32768f }, disk.pcm(block.id), 0f)
        val next = open()
        assertTrue("A saved stop must not be reported as lost", next.recoverDailyAudio(0, block.start + 5000) { AudioStage.QUEUE })
        assertTrue(next.dailyJournal.cleanupPending)
        assertTrue(file.isFile)
        assertEquals(block.start + 1500, next.clips().single().getLong("start"))
        check(stop.delete() && stop.parentFile!!.delete())
        check(hold.delete() && hold.parentFile!!.delete())
        next.dailyJournal.retryCleanup()
        assertFalse(next.dailyJournal.cleanupPending || file.exists())
        assertRecovered(1500, 3)
    }

    @Test fun anExpiredBlockedDraftDoesNotPreventReadingAndSavingNewRecordings() {
        append(0)
        val hold = File(file.path + ".new").also { check(it.mkdir()) }.resolve("hold")
        hold.writeText("fixture")
        disk.add(pcm, block.start, id = block.id)
        disk.dailyJournal.retire(block.id)
        val now = block.start + 14 * 86_400_000L
        val fresh = disk.add(pcm, now)
        repeat(2) {
            disk.prune(7, now)
            assertTrue(disk.dailyJournal.cleanupPending)
            assertEquals(listOf(fresh), disk.clips().map { it.audioClipId() })
            assertTrue(disk.hasStoredPcm(fresh))
            assertFalse(disk.hasStoredPcm(block.id))
        }
        val next = open()
        assertTrue(next.recoverDailyAudio(7, now) { AudioStage.QUEUE })
        next.prune(7, now)
        assertTrue(next.dailyJournal.cleanupPending)
        check(hold.delete() && hold.parentFile!!.delete())
        next.dailyJournal.retryCleanup()
        assertFalse(next.dailyJournal.cleanupPending || file.exists())
        assertEquals(listOf(fresh), open().clips().map { it.audioClipId() })
    }

    private fun readOnlyDraftDirectory(action: () -> Unit) {
        val dir = file.parentFile!!
        assertTrue(dir.setWritable(false, false))
        try { action() } finally { assertTrue(dir.setWritable(true)) }
    }

    @Test fun aFailedPrimaryUnlinkCannotRecoverDiscardedSpeechOnEitherRestart() {
        append(0)
        append(1)
        readOnlyDraftDirectory {
            disk.dailyJournal.discard(block.id)
            assertTrue(disk.dailyJournal.cleanupPending)
            val blocked = open()
            assertTrue(blocked.recoverDailyAudio(0, block.start + 3000) { AudioStage.QUEUE })
            assertTrue(blocked.clips().isEmpty())
            assertTrue(blocked.dailyJournal.cleanupPending)
        }
        repeat(2) {
            val restarted = open()
            assertTrue(restarted.recoverDailyAudio(0, block.start + 4000) { AudioStage.QUEUE })
            assertTrue(restarted.clips().isEmpty())
            assertFalse(file.exists() || restarted.dailyJournal.cleanupPending)
        }
    }

    @Test fun aListedButInaccessibleDraftCannotBeMistakenForAnAbsentFile() {
        append(0)
        append(1)
        val dir = file.parentFile!!
        check(dir.setExecutable(false, false))
        try {
            assertTrue(file.name in checkNotNull(dir.list()))
            assertFalse(file.exists())
            disk.dailyJournal.discard(block.id)
            assertTrue(disk.dailyJournal.cleanupPending)
            assertThrows(IllegalStateException::class.java) { disk.dailyJournal.remove(block.id) }
            disk.dailyJournal.retryCleanup()
            assertTrue(disk.dailyJournal.cleanupPending)
        } finally { check(dir.setExecutable(true)) }
        repeat(2) {
            val store = open()
            assertTrue(store.recoverDailyAudio(0, block.start + 3000) { AudioStage.QUEUE })
            assertTrue(store.clips().isEmpty())
            assertFalse(file.exists() || store.dailyJournal.cleanupPending)
        }
    }

    @Test fun aListedButInaccessibleDraftHoldsAnExplicitClearOpenUntilItCanBeRemoved() {
        append(0)
        val dir = file.parentFile!!
        disk.clips()
        check(dir.setExecutable(false, false))
        try {
            assertThrows(IllegalStateException::class.java) { disk.clear() }
            assertTrue(disk.clearPending)
        } finally { check(dir.setExecutable(true)) }
        val retry = open()
        assertTrue(retry.recoverDailyAudio(0, block.start + 3000) { AudioStage.QUEUE })
        retry.retryClear()
        assertFalse(retry.clearPending || file.exists())
        assertTrue(retry.clips().isEmpty())
    }

    @Test fun expiryRetriesAnUnreadableDirectoryWithoutBlockingNewRecordings() {
        append(0)
        val now = block.start + 14 * 86_400_000L
        val fresh = disk.add(pcm, now)
        val dir = file.parentFile!!
        check(dir.setExecutable(false, false))
        try {
            disk.prune(7, now)
            assertTrue(disk.dailyJournal.cleanupPending)
            assertTrue(disk.hasStoredPcm(fresh))
            assertEquals(fresh, disk.clips().single().audioClipId())
        } finally { check(dir.setExecutable(true)) }
        assertTrue(file.isFile)
        disk.prune(7, now)
        assertFalse(file.exists() || disk.dailyJournal.cleanupPending)
        assertTrue(open().hasStoredPcm(fresh))
    }

    @Test fun anExpiredDraftThatCannotBeUnlinkedMarkedOrTruncatedDoesNotBlockTheList() =
        expireWithBlockedDraft(committed = false)

    @Test fun anExpiredDraftWithCommittedPcmCannotReappearWhenRetentionIsRelaxedAfterRestart() =
        expireWithBlockedDraft(committed = true)

    private fun expireWithBlockedDraft(committed: Boolean) {
        append(0)
        append(1)
        if (committed) disk.add(pcm + pcm, block.start, id = block.id)
        val now = block.start + 14 * 86_400_000L
        val fresh = disk.add(pcm, now)
        val marker = temp.root.resolve("${block.id}.daily-discard").also { check(it.mkdir()) }
        check(file.setWritable(false, false))
        try {
            readOnlyDraftDirectory {
                disk.prune(7, now)
                assertTrue(disk.dailyJournal.cleanupPending)
                assertEquals(fresh, disk.clips().single().audioClipId())
            }
        } finally {
            check(file.setWritable(true))
            check(marker.delete())
        }
        val next = open()
        assertTrue(next.recoverDailyAudio(0, now) { AudioStage.QUEUE })
        next.prune(0, now)
        assertEquals(listOf(fresh), next.clips().map { it.audioClipId() })
        assertFalse(next.dailyJournal.cleanupPending || next.expiryCleanupPending || file.exists())
        assertTrue(open().hasStoredPcm(fresh))
    }

    @Test fun aBlockedStopStageCannotReviveAnExpiredUnindexedDraftAfterRetentionChanges() =
        expireUnindexedStop(startingUp = false)

    @Test fun startupExpiryOfAnUnindexedStopDoesNotReportSpeechLostOnAStuckReplacement() =
        expireUnindexedStop(startingUp = true)

    private fun expireUnindexedStop(startingUp: Boolean) {
        append(0)
        append(1)
        val stop = temp.root.resolve("${block.id}.pcm.enc")
        val bytes = ByteBuffer.allocate(pcm.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        bytes.asShortBuffer().put(pcm)
        disk.writeVersion1(stop.name, bytes.array())
        val stage = File(stop.path + ".new").also { check(it.mkdir()) }
        val hold = stage.resolve("hold").also { it.writeText("fixture") }
        val now = block.start + 14 * 86_400_000L
        val original = open()
        if (startingUp) assertTrue(original.recoverDailyAudio(7, now) { AudioStage.QUEUE })
        else original.prune(7, now)
        val next = open()
        assertTrue(next.recoverDailyAudio(0, now) { AudioStage.QUEUE })
        assertTrue(next.clips().isEmpty())
        assertTrue(next.expiryCleanupPending)
        check(hold.delete())
        next.prune(0, now)
        assertFalse(next.expiryCleanupPending || stop.exists() || file.exists() || stage.exists())
    }

    @Test fun aClearAfterDisablingExpiryRetiresAStaleUnreadableDirectoryWarning() {
        append(0)
        val now = block.start + 14 * 86_400_000L
        val dir = file.parentFile!!
        check(dir.setExecutable(false, false))
        try {
            disk.prune(7, now)
            assertTrue(disk.dailyJournal.cleanupPending)
        } finally { check(dir.setExecutable(true)) }
        disk.prune(0, now)
        disk.clear()
        disk.dailyJournal.retryCleanup()
        assertFalse(disk.clearPending || file.exists())
        assertFalse(disk.dailyJournal.cleanupPending)
    }

    @Test fun aRecoveredDraftCanRepairItsWarningEvenAfterAnotherRestart() {
        append(0)
        val after = AudioSaveGap(block.start + 4_000, block.start + 5_000)
        disk.saveGaps.failed(block.start, block.start + 1_000)
        disk.saveGaps.failed(after.start, after.end)
        val gapFile = temp.root.resolve("save-gaps.enc")
        val first = open()
        check(gapFile.setReadable(false, false))
        try {
            assertThrows(IOException::class.java) { gapFile.readBytes() }
            assertTrue(first.recoverDailyAudio(0, block.start + 6_000) { AudioStage.QUEUE })
            assertTrue(first.hasStoredPcm(block.id))
        } finally { check(gapFile.setReadable(true)) }
        val next = open()
        next.saveGaps.load()
        assertTrue(next.recoverDailyAudio(0, block.start + 7_000) { AudioStage.QUEUE })
        assertEquals(listOf(after), next.saveGaps.pending)
        assertEquals(listOf(after), open().saveGaps.apply { load() }.pending)
        assertFalse(file.exists() || next.dailyJournal.cleanupPending)
        assertEquals(listOf(block.id), next.clips().map { it.audioClipId() })
    }

    @Test fun changingRetentionAfterAStartupExpiryCannotBringBackDiscardedSpeech() {
        append(0)
        append(1)
        val now = block.start + 14 * 86_400_000L
        readOnlyDraftDirectory {
            val initial = open()
            assertTrue(initial.recoverDailyAudio(7, now) { AudioStage.QUEUE })
            assertTrue(initial.clips().isEmpty() && initial.dailyJournal.cleanupPending)
        }
        repeat(2) {
            val store = open()
            assertTrue(store.recoverDailyAudio(0, now) { AudioStage.QUEUE })
            assertTrue(store.clips().isEmpty())
            assertFalse(file.exists() || store.dailyJournal.cleanupPending)
        }
    }

    @Test fun expiryCannotHideAnUnlinkedDraftFromExplicitCleanup() {
        append(0)
        val before = block.start + 2 * 86_400_000L
        fun cleanup() = disk.applyExplicitCleanup(before, emptySet()) { it }
        readOnlyDraftDirectory {
            disk.prune(7, block.start + 14 * 86_400_000L)
            assertTrue(file.exists() && disk.dailyJournal.cleanupPending)
            assertThrows(IllegalStateException::class.java) { cleanup() }
        }
        cleanup()
        assertFalse(file.exists() || disk.dailyJournal.cleanupPending)
    }

    @Test fun aBlockedStageOnAnAutomaticallyDiscardedSilentBlockAllowsLaterSpeechToFinish() {
        append(0)
        val hold = File(file.path + ".new").also { check(it.mkdir()) }.resolve("hold")
        hold.writeText("fixture")
        disk.add(ShortArray(SAMPLE_RATE), block.start, id = block.id)
        disk.dailyJournal.retire(block.id)
        val later = disk.add(ShortArray(21 * SAMPLE_RATE) { 91 }, block.start + 60_000)
        val voice = Voiceprint(floatArrayOf(1f, 0f), .8)
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) =
                if (pcm.first() == 0f) emptyList() else listOf(VoiceSegment(0, pcm.copyOf(), voice.vector))
            override fun transcribe(samples: FloatArray) = "雨停了。"
        }
        val published = mutableListOf<String>()
        AudioProcessor(disk, Any(), speech, voice).drain({ true }) { published += it.clipId; "fixture" }
        assertEquals(listOf(later), published)
        assertTrue(disk.dailyJournal.cleanupPending)
        assertFalse(disk.hasStoredPcm(block.id))
        assertTrue(hold.delete() && hold.parentFile!!.delete())
        disk.dailyJournal.retryCleanup()
        assertFalse(disk.dailyJournal.cleanupPending || file.exists())
    }

    @Test fun aBlockedStageCannotHideOrRepublishAFullyDiscardedCheckpoint() {
        append(0)
        val hold = File(file.path + ".new").also { check(it.mkdir()) }.resolve("hold")
        hold.writeText("fixture")
        assertThrows(IllegalStateException::class.java) { erase(1500) }
        assertTrue(file.exists())
        assertEquals(SAMPLE_RATE, queue.samplesToSkip(block.start, SAMPLE_RATE))
        disk.dailyJournal.discard(block.id)
        assertFalse(file.exists())
        assertTrue(disk.dailyJournal.hasResidualFiles() && disk.dailyJournal.cleanupPending)
        val next = open()
        assertTrue(next.recoverDailyAudio(0, block.start + 2000) { AudioStage.QUEUE })
        assertTrue(next.clips().isEmpty())
        assertTrue(next.dailyJournal.cleanupPending)
        check(hold.delete() && hold.parentFile!!.delete())
        next.dailyJournal.retryCleanup()
        assertFalse(next.dailyJournal.hasResidualFiles() || next.dailyJournal.cleanupPending)
        val done = open()
        assertTrue(done.recoverDailyAudio(0, block.start + 3000) { AudioStage.QUEUE })
        assertTrue(done.clips().isEmpty())
    }

    @Test fun aStoppedCheckpointWithoutPcmIsReachableFromSettings() {
        append(0)
        val queries = AudioQueries(disk, AudioLedger(disk), { 0 })
        assertFalse("Still recording", queries.storageUsage().canClear)
        val stop = temp.root.resolve("${block.id}.pcm.enc.new").also { check(it.mkdir()) }
        assertThrows(IOException::class.java) {
            disk.add(pcm, block.start, block.scope, block.run, id = block.id,
                firstFrame = block.firstFrame, dailySession = block.session)
        }
        stop.delete()
        assertFalse(disk.hasStoredPcm(block.id))
        assertTrue(file.isFile)
        assertTrue(queries.storageUsage().canClear)
        disk.clear()
        assertFalse(file.exists())
    }

    @Test fun queuedCheckpointsAndTheFinalSaveCannotBringBackAnErasedPrefix() {
        val tasks = ArrayDeque<Runnable>()
        val worker = Executor { tasks.addLast(it) }
        val draft = DailyAudioWrites(worker).Draft(block)
        for (second in 1..5) draft.protect(pcm, second * SAMPLE_RATE) { offset, part ->
            disk.dailyJournal.appendRetained(block, offset, part, queue.samplesToSkip(block.start, offset + part.size))
        }
        val session = CaptureSession()
        var saved: ShortArray? = null
        queue.enqueuePcm(worker, block.run, block.start, pcm, session, { session }, {}, checkNotNull(queue.reserve())) {
            saved = it.copyOfRange(queue.samplesToSkip(block.start, it.size), it.size)
        }
        tasks.removeFirst().run()
        assertTrue(file.exists())
        assertTrue(erase(2213))
        assertFalse(file.exists())
        tasks.forEach { it.run() }
        assertArrayEquals(pcm.copyOfRange(2213 * SAMPLE_RATE / 1000, pcm.size), saved)
        assertRecovered(2213, 5)
    }

    @Test fun anUnverifiedStopCopyBlocksReplacementAndRetryKeepsTheLongestVerifiedSuffix() {
        append(0)
        val stop = temp.root.resolve("${block.id}.pcm.enc")
        val backup = File(stop.path + ".bak")
        val staged = File(stop.path + ".new")
        fun copy(seconds: Int): ByteArray {
            val count = seconds * SAMPLE_RATE
            val bytes = ByteBuffer.allocate(2 * count).order(ByteOrder.LITTLE_ENDIAN)
            bytes.asShortBuffer().put(pcm, 0, count)
            disk.writeVersion1(stop.name, bytes.array())
            return stop.readBytes()
        }
        val longest = copy(4)
        val middle = copy(3)
        val shortest = copy(2)
        backup.writeBytes(longest.copyOf(11))
        staged.writeBytes(middle)
        val original = file.readBytes()
        val until = block.start + 1531
        assertThrows(IllegalStateException::class.java) {
            disk.deleteBetween(block.start, until, matchRef = { it == block.id }) { queue.forget(block.start, until) }
        }
        assertEquals(0, queue.samplesToSkip(block.start, pcm.size))
        assertFalse(erase(1531))
        assertArrayEquals(original, file.readBytes())
        assertArrayEquals(shortest, stop.readBytes())
        assertArrayEquals(middle, staged.readBytes())
        assertArrayEquals(longest.copyOf(11), backup.readBytes())
        backup.writeBytes(longest)
        failReplacement(1531)
        assertArrayEquals(longest, backup.readBytes())
        assertTrue(erase(1531))
        assertFalse(stop.exists() || backup.exists() || staged.exists())
        assertRecovered(1531, 4)
    }
}
