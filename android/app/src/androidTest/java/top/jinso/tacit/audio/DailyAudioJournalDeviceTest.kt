package top.jinso.tacit.audio

import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** Only generated PCM in a new private directory. Never touches live recording files or preferences. */
class DailyAudioJournalDeviceTest {
    private val now = System.currentTimeMillis()
    private val first = DailyBlock(now - 60_000, UUID.randomUUID().toString(), 0, UUID.randomUUID().toString(), "fixture")
    private val second = first.copy(start = first.start + 30_000, firstFrame = 30L * SAMPLE_RATE,
        id = UUID.randomUUID().toString())

    private fun isolated(test: (File) -> Unit) {
        val root = InstrumentationRegistry.getInstrumentation().targetContext.noBackupFilesDir
        val dir = File(root, "test-daily-${UUID.randomUUID()}")
        try { test(dir) } finally { dir.deleteRecursively() }
    }

    private fun open(dir: File) = EncryptedAudioStore(dir, ::openAudioKeystoreKey)
    private fun File.pending(block: DailyBlock) = resolve("daily-pending/${block.id}.enc")
    private fun EncryptedAudioStore.resume(days: Int = 7) = recoverDailyAudio(days, now) { AudioStage.QUEUE }
    private fun seconds(n: Int, amplitude: Int) = ShortArray(SAMPLE_RATE * n) { amplitude.toShort() }

    @Test fun replacementRecoversOnlyCheckedSamplesAndKeepsTheOriginalUtteranceContinuous() = isolated { dir ->
        val store = open(dir)
        val pending = store.dailyJournal
        var queued = 0
        val buffer = DailyAudioBuffer({}, { pcm, start, run, frame, _ ->
            store.add(pcm, start, captureRun = run, firstFrame = frame,
                dailySession = first.session, id = first.id)
            pending.remove(first.id)
            queued = 0
        }, {}, protect = { pcm, size, start, run, frame ->
            val block = (if (frame == 0L) first else second).copy(run = run, start = start, firstFrame = frame)
            pending.append(block, queued, pcm.copyOfRange(queued, size))
            queued = size
        })
        repeat(56) { i ->
            buffer.append(seconds(1, i + 1), SAMPLE_RATE, first.start + (i + 1) * 1000L)
            buffer.checkpoint()
        }
        buffer.append(ShortArray(1600) { -777 }, 1600, first.start + 56_100)
        // No finish/interrupt. The actual microphone check for the last read never ran.
        val encrypted = dir.pending(second).readBytes()
        assertFalse(encrypted.decodeToString().contains(first.session))
        assertFalse(encrypted.decodeToString().contains("8\u0000".repeat(32))) // 56 as little-endian PCM16
        val next = open(dir)
        next.resume()
        assertEquals(2, next.clips().size)
        val tail = next.clip(second.id)!!
        assertTrue(continuousAudio(next.clip(first.id)!!, tail))
        assertEquals(second.firstFrame, tail.getLong("cutFirst"))
        val recovered = next.pcm(second.id)
        assertEquals(SAMPLE_RATE * 26, recovered.size)
        assertTrue(recovered.indices.all { recovered[it] == (31 + it / SAMPLE_RATE) / 32768f })
        assertFalse(dir.pending(second).exists())
        // A second death after the index commit but before the temporary file was removed.
        dir.pending(second).writeBytes(encrypted)
        open(dir).apply { resume(); assertEquals(2, clips().size) }
        assertFalse(dir.pending(second).exists())
    }

    @Test fun interruptedOrReorderedAppendsCannotPolluteAValidPrefix() = isolated { dir ->
        val journal = open(dir).dailyJournal
        for (block in listOf(first, second)) {
            journal.append(block, 0, seconds(1, 1))
        }
        val offset = dir.pending(second).length().toInt()
        for (block in listOf(first, second)) journal.append(block, SAMPLE_RATE, seconds(1, 2))
        val file = dir.pending(first)
        RandomAccessFile(file, "rw").use { it.setLength(it.length() - 3) }
        // A complete, correctly encrypted record is still invalid at a different sample offset.
        val other = dir.pending(second)
        val bytes = other.readBytes()
        other.appendBytes(bytes.copyOfRange(offset, bytes.size))
        val next = open(dir)
        next.resume()
        assertEquals(SAMPLE_RATE, next.pcm(first.id).size)
        assertEquals(2 * SAMPLE_RATE, next.pcm(second.id).size)
    }

    @Test fun aBlockedJournalCannotDisableTheNormalSaveOrConsumeLiveDataOnRetry() = isolated { dir ->
        val store = open(dir)
        val path = dir.resolve("daily-pending")
        check(path.createNewFile()) // the directory cannot be created
        store.resume()
        val writes = DailyAudioWrites { it.run() }
        val draft = writes.Draft(first)
        val full = seconds(30, 9)
        draft.protect(full, SAMPLE_RATE) { offset, part -> store.dailyJournal.append(first, offset, part) }
        store.add(full, first.start, id = first.id)
        store.prune(7, now)
        check(path.delete())
        assertTrue(store.resume())
        store.dailyJournal.append(second, 0, seconds(1, 2))
        assertTrue(store.resume())
        assertEquals(listOf(first.id), store.clips().map { it.audioClipId() })
        assertArrayEquals(FloatArray(full.size) { 9 / 32768f }, store.pcm(first.id), 0f)
        assertTrue(dir.pending(second).exists())
    }

    private fun failingIndex(dir: File) =
        EncryptedAudioStore(dir, ::openAudioKeystoreKey, openIndex = { file, key, building ->
            val db = SqlCipherAudioIndex.open(file, key, rollbackJournal = building)
            object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    if (change.clips.isNotEmpty()) throw IOException("Synthetic full volume")
                    db.write(change)
                }
            }
        })

    @Test fun diskFailureKeepsBothThePendingPrefixAndTheLongerCommittedPcmUntilRetry() = isolated { dir ->
        val store = failingIndex(dir)
        store.dailyJournal.append(first, 0, seconds(1, 7))
        assertTrue(runCatching { store.add(seconds(2, 7), first.start, id = first.id) }.exceptionOrNull() is IOException)
        store.saveGaps.failed(first.start - 500, first.start + 2500)
        // Even a failed first recovery cannot disable the rest of the audio library.
        assertFalse(store.resume())
        assertTrue(dir.pending(first).isFile)
        assertTrue(store.clips().isEmpty())
        val next = open(dir)
        next.resume()
        assertEquals(2 * SAMPLE_RATE, next.pcm(first.id).size)
        assertEquals(listOf(AudioSaveGap(first.start - 500, first.start),
            AudioSaveGap(first.start + 2000, first.start + 2500)), next.saveGaps.pending)
        assertFalse(dir.pending(first).exists())
    }

    @Test fun aComputerPurgeLeavesANewJournalStartingAtReceiptWithoutLosingTheNextWords() = isolated { dir ->
        val store = open(dir)
        val queue = PendingAudioWrites()
        val received = first.start + 1200
        val cutoff = first.start + 850
        val pcm = ShortArray(3 * SAMPLE_RATE) { (it % 197 + 1).toShort() }
        store.dailyJournal.append(first, 0, pcm.copyOf(SAMPLE_RATE))
        store.applyExplicitCleanup(cutoff, emptySet(), beforeErase = { queue.forgetBefore(AudioPurge(cutoff, received)) }) { it }
        assertFalse(dir.pending(first).exists())
        for (offset in SAMPLE_RATE until pcm.size step SAMPLE_RATE) {
            val end = offset + SAMPLE_RATE
            store.dailyJournal.appendRetained(first, offset, pcm.copyOfRange(offset, end), queue.samplesToSkip(first.start, end))
        }
        store.applyExplicitCleanup(cutoff, emptySet(), beforeErase = { queue.forgetBefore(AudioPurge(cutoff, received + 9000)) }) { it }
        val reopened = open(dir)
        assertTrue(reopened.resume())
        val clip = reopened.clips().single()
        assertEquals(received, clip.getLong("start"))
        val skip = SAMPLE_RATE * 12 / 10
        assertEquals(skip, clip.getInt("cutFirst"))
        assertArrayEquals(FloatArray(pcm.size - skip) { pcm[it + skip] / 32768f }, reopened.pcm(first.id), 0f)
    }

    @Test fun deletionWhileTheBlockGrowsKeepsOnlyTheNewSuffixThroughTwoRestarts() {
        // The worker may get the deletion before, during or after the corresponding checkpoint.
        for (checked in listOf(0, SAMPLE_RATE, 2 * SAMPLE_RATE)) isolated { dir ->
            val store = open(dir)
            val block = first.copy(captureStamp = "fixture")
            val source = ShortArray(3 * SAMPLE_RATE) { (it % 193 + 17).toShort() }
            val until = first.start + 1213
            val skip = 1213 * SAMPLE_RATE / 1000
            if (checked > 0) store.dailyJournal.append(block, 0, source.copyOf(checked))
            val writes = PendingAudioWrites()
            assertTrue(store.deleteBetween(first.start - 900_000, until) { writes.forget(first.start - 900_000, until) })
            for (offset in checked until source.size step SAMPLE_RATE) {
                val part = source.copyOfRange(offset, offset + SAMPLE_RATE)
                store.dailyJournal.appendRetained(block, offset, part, writes.samplesToSkip(first.start, offset + part.size))
            }
            repeat(2) {
                val reopened = open(dir)
                assertTrue(reopened.resume())
                val clip = reopened.clips().single()
                assertEquals(first.id, clip.audioClipId())
                assertEquals(until, clip.getLong("start"))
                assertEquals(skip, clip.getInt("cutFirst"))
                assertEquals(first.run, clip.getString("captureRun"))
                assertEquals(first.session, clip.getString("dailySession"))
                assertEquals("fixture", clip.getString(CAPTURE_DURING_ERASURE))
                assertArrayEquals(FloatArray(source.size - skip) { source[it + skip] / 32768f }, reopened.pcm(first.id), 0f)
                assertFalse(dir.pending(first).exists())
            }
        }
    }

    @Test fun aFailedTrimDoesNotBreakLaterAppendsOrRetryAcrossRestarts() = isolated { dir ->
        val store = open(dir)
        val writes = PendingAudioWrites()
        val samples = ShortArray(5 * SAMPLE_RATE) { (1 + it % 30011).toShort() }
        fun append(i: Int) {
            val from = i * SAMPLE_RATE
            val end = from + SAMPLE_RATE
            store.dailyJournal.appendRetained(first, from, samples.copyOfRange(from, end),
                writes.samplesToSkip(first.start, end))
        }
        fun cut(milliseconds: Int) = store.deleteBetween(first.start - 900_000, first.start + milliseconds) {
            writes.forget(first.start - 900_000, first.start + milliseconds)
        }
        append(0)
        append(1)
        // Fail the actual rename/write path, leaving the two original seconds on disk.
        check(File(dir.pending(first).path + ".new").mkdir())
        assertThrows(IOException::class.java) { cut(1000) }
        append(2)
        append(3)
        assertTrue(cut(3500))
        append(4)
        val skip = SAMPLE_RATE * 7 / 2
        repeat(2) {
            val next = open(dir)
            assertTrue(next.resume())
            assertEquals(first.start + 3500, next.clips().single().getLong("start"))
            assertArrayEquals(FloatArray(samples.size - skip) { samples[it + skip] / 32768f }, next.pcm(first.id), 0f)
        }
    }

    @Test fun aStopAfterAFailedCutKeepsTheSameSampleOriginEvenWhenTheIndexWriteFails() = isolated { dir ->
        val store = failingIndex(dir)
        val writes = PendingAudioWrites()
        val samples = ShortArray(5 * SAMPLE_RATE) { (1 + it % 30011).toShort() }
        fun append(i: Int) {
            val offset = i * SAMPLE_RATE
            val end = offset + SAMPLE_RATE
            store.dailyJournal.appendRetained(first, offset, samples.copyOfRange(offset, end),
                writes.samplesToSkip(first.start, end))
        }
        append(0)
        append(1)
        val from = first.start - 900_000
        val until = first.start + 1000
        check(File(dir.pending(first).path + ".new").mkdir())
        assertThrows(IOException::class.java) { store.deleteBetween(from, until) { writes.forget(from, until) } }
        append(2)
        append(3)
        val skip = writes.samplesToSkip(first.start, samples.size)
        assertEquals(SAMPLE_RATE, skip)
        val retained = samples.copyOfRange(skip, samples.size)
        assertThrows(IOException::class.java) {
            store.add(retained, until, first.scope, first.run, id = first.id,
                firstFrame = first.firstFrame + skip, dailySession = first.session)
        }
        assertTrue(dir.resolve("${first.id}.pcm.enc").isFile)
        repeat(2) {
            val reopened = open(dir)
            assertTrue(reopened.resume())
            val clip = reopened.clips().single()
            assertEquals(until, clip.getLong("start"))
            assertEquals(first.firstFrame + skip, clip.getLong("cutFirst"))
            assertArrayEquals(FloatArray(retained.size) { retained[it] / 32768f }, reopened.pcm(first.id), 0f)
        }
    }

    @Test fun aBlockedTrimCannotLoseTheNewRecordingAtStopOrOnRestart() {
        for (indexFails in listOf(false, true)) isolated { dir ->
            val store = if (indexFails) failingIndex(dir) else open(dir)
            val writes = PendingAudioWrites()
            val source = ShortArray(3 * SAMPLE_RATE) { (it % 30103 + 1).toShort() }
            val draft = DailyAudioWrites { it.run() }.Draft(first)
            fun checkpoint(count: Int) = draft.protect(source, count) { offset, part ->
                store.dailyJournal.appendRetained(first, offset, part, writes.samplesToSkip(first.start, count))
            }
            checkpoint(SAMPLE_RATE)
            val journal = dir.pending(first)
            fun obstruct(suffix: String) = File(journal.path + suffix).also { check(it.mkdir()) }
                .resolve("hold").also { it.writeText("fixture") }
            val trim = obstruct(".new")
            val until = first.start + 1500
            assertThrows(IllegalStateException::class.java) {
                store.deleteBetween(first.start - 900_000, until) { writes.forget(first.start - 900_000, until) }
            }
            checkpoint(2 * SAMPLE_RATE)
            checkpoint(3 * SAMPLE_RATE)
            val skip = writes.samplesToSkip(first.start, source.size)
            val retained = source.copyOfRange(skip, source.size)
            // In one case no journal replacement can succeed. In the other the SQL insert fails.
            val stop = if (indexFails) null else obstruct(".stop")
            fun save() = store.add(retained, until, first.scope, first.run, id = first.id,
                firstFrame = first.firstFrame + skip, dailySession = first.session)
            if (indexFails) assertThrows(IOException::class.java) { save() } else save()
            assertTrue(dir.resolve("${first.id}.pcm.enc").isFile)
            assertThrows(IllegalStateException::class.java) { store.dailyJournal.remove(first.id) }
            store.indexDbOrNull()!!.close()
            val offline = open(dir)
            assertTrue(offline.resume())
            assertTrue(offline.dailyJournal.cleanupPending && journal.isFile)
            assertEquals(until, offline.clips().single().getLong("start"))
            assertArrayEquals(FloatArray(retained.size) { retained[it] / 32768f }, offline.pcm(first.id), 0f)
            listOfNotNull(trim, stop).forEach { check(it.delete() && it.parentFile!!.delete()) }
            offline.dailyJournal.retryCleanup()
            assertFalse(offline.dailyJournal.cleanupPending || journal.exists())
            offline.indexDbOrNull()!!.close()
            repeat(2) {
                val reopened = open(dir)
                assertTrue(reopened.resume())
                val clip = reopened.clips().single()
                assertEquals(until, clip.getLong("start"))
                assertEquals(first.firstFrame + skip, clip.getLong("cutFirst"))
                assertArrayEquals(FloatArray(retained.size) { retained[it] / 32768f }, reopened.pcm(first.id), 0f)
                assertFalse(journal.exists())
                reopened.indexDbOrNull()!!.close()
            }
        }
    }

    @Test fun aLostSqlCipherReplyDoesNotDecideWhetherToDiscardQueuedAudio() {
        for (committed in listOf(false, true)) isolated { dir ->
            var offline = false
            val store = EncryptedAudioStore(dir, ::openAudioKeystoreKey, openIndex = { file, key, _ ->
                val db = SqlCipherAudioIndex.shared(file, key)
                object : AudioIndexDb by db {
                    override fun write(change: AudioIndexChange) {
                        if (!change.clearClips || committed) db.write(change)
                        if (change.clearClips) {
                            offline = true
                            throw IOException("lost commit acknowledgement")
                        }
                    }
                    override fun state(key: String) = if (offline) throw IOException("read failed") else db.state(key)
                    override fun read() = if (offline) throw IOException("reload failed") else db.read()
                }
            })
            val old = store.add(seconds(1, 7), first.start)
            val queue = PendingAudioWrites(1)
            val owner = CaptureSession(5)
            lateinit var pending: Runnable
            queue.enqueuePcm({ pending = it }, first.run, first.start, seconds(1, 45), owner, { owner.next() }, {},
                checkNotNull(queue.reserve())) { samples ->
                if (store.acceptsCapture(owner.generation)) store.add(samples, first.start, id = first.id)
            }
            assertThrows(IOException::class.java) { store.clear(owner.generation) { fail("still unknown") } }
            assertTrue(store.clearOutcomeUnknown)
            var attempts = 0
            queue.waitForClear {
                attempts++
                assertThrows(IOException::class.java) { store.resolveClearOutcome() }
            }
            pending.run()
            assertEquals(1, attempts)
            assertTrue(queue.hasPendingWrites)
            assertFalse(queue.hasCapacity)
            assertTrue(store.acceptsCapture(owner.next().generation))
            store.dailyJournal.append(second, 0, seconds(1, 81))
            offline = false
            store.retryClear()
            queue.clearResolved()
            assertFalse(queue.hasPendingWrites)
            assertTrue(queue.hasCapacity)
            assertTrue(store.acceptsCapture(owner.next().generation))
            val fresh = store.add(seconds(1, 79), second.start)
            store.indexDbOrNull()!!.close()
            val next = open(dir)
            assertTrue(next.resume())
            assertArrayEquals(FloatArray(SAMPLE_RATE) { 81 / 32768f }, next.pcm(second.id), 0f)
            assertEquals(!committed, next.hasStoredPcm(old))
            assertEquals(!committed, next.hasStoredPcm(first.id))
            if (!committed) assertArrayEquals(FloatArray(SAMPLE_RATE) { 45 / 32768f }, next.pcm(first.id), 0f)
            assertArrayEquals(FloatArray(SAMPLE_RATE) { 79 / 32768f }, next.pcm(fresh), 0f)
        }
    }

    @Test fun deletingASentenceWaitsForTheTailJournalEvenAfterLosingBothPcmFiles() = isolated { dir ->
        val store = open(dir)
        store.add(seconds(30, 82), first.start, captureRun = first.run, id = first.id)
        store.add(seconds(1, 23), second.start, captureRun = first.run, id = second.id)
        val row = JSONObject().put("start", 29 * SAMPLE_RATE).put("length", SAMPLE_RATE)
            .put("nextAudio", AudioContinuation(second.id, SAMPLE_RATE).json()).put("text", "纸船")
        store.addTranscript(JSONObject().put("recordId", "record").put("clipId", first.id)
            .put("conversationId", "scene").put("start", second.start - 1000).put("end", second.start + 1000)
            .put("utterances", JSONArray().put(row)))
        store.save()
        store.dailyJournal.append(second, 0, seconds(1, 23))
        val journal = dir.pending(second)
        val hold = File(journal.path + ".new").also { check(it.mkdir()) }.resolve("hold").also { it.writeText("fixture") }
        assertThrows(IllegalStateException::class.java) { store.clear() }
        // Simulate a prior version having unlinked the PCM first.
        for (id in listOf(first.id, second.id)) check(dir.resolve("$id.pcm.enc").delete())
        store.indexDbOrNull()!!.close()
        val next = open(dir)
        assertThrows(IllegalStateException::class.java) { next.deleteRecord("record") }
        assertTrue(journal.isFile && next.transcript("record") != null)
        check(hold.delete())
        next.deleteRecord("record")
        assertFalse(journal.exists())
        assertNull(next.transcript("record"))
        assertTrue(next.clearPending)
        next.retryClear()
        assertFalse(next.clearPending)
    }

    @Test fun retryAfterALastClipCheckpointFailureNeverDeletesLaterPcm() = isolated { dir ->
        val interrupted = EncryptedAudioStore(dir, ::openAudioKeystoreKey, openIndex = { file, key, building ->
            val db = if (building) SqlCipherAudioIndex.open(file, key, rollbackJournal = true)
                else SqlCipherAudioIndex.shared(file, key)
            object : AudioIndexDb by db {
                override fun checkpoint() = if (building) db.checkpoint() else false
            }
        })
        val old = interrupted.add(seconds(1, 91), first.start)
        val row = JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", "v")
        val clip = interrupted.clip(old)!!.put("conversation", "sample").put("analyzed", true)
            .put("utterances", JSONArray().put(row))
        interrupted.addConversation(JSONObject().put("id", "sample"))
        interrupted.save(clip)
        assertThrows(IllegalStateException::class.java) {
            interrupted.deleteConversationAudio("sample", setOf(old))
        }
        assertTrue(interrupted.conversationDeletePending && interrupted.clips().isEmpty())
        assertFalse(interrupted.hasStoredPcm(old))
        interrupted.indexDbOrNull()!!.close()
        val reopened = open(dir)
        val fresh = reopened.add(seconds(1, 59), first.start - 3000)
        assertTrue(reopened.conversationDeletePending)
        repeat(2) { reopened.retryClear() }
        reopened.indexDbOrNull()!!.close()
        val done = open(dir)
        assertFalse(done.conversationDeletePending || done.clearPending)
        assertEquals(fresh, done.clips().single().audioClipId())
        assertArrayEquals(FloatArray(SAMPLE_RATE) { 59 / 32768f }, done.pcm(fresh), 0f)
    }

    @Test fun aClearInterruptedAfterTheSqlCipherCommitKeepsOnlySubsequentCaptures() = isolated { dir ->
        val interrupted = EncryptedAudioStore(dir, ::openAudioKeystoreKey, openIndex = { file, key, _ ->
            val db = SqlCipherAudioIndex.shared(file, key)
            object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    db.write(change)
                    if (change.clearClips) throw IOException("interrupted after commit")
                }
            }
        })
        val old = interrupted.add(seconds(1, 91), first.start)
        interrupted.dailyJournal.append(first, 0, seconds(1, 17))
        interrupted.saveGaps.failed(first.start - 5000, first.start - 2000)
        val gapFile = File(dir, "save-gaps.enc")
        val oldGapFile = gapFile.readBytes()
        assertThrows(IOException::class.java) { interrupted.clear() }
        assertTrue(interrupted.saveGaps.pending.isEmpty())
        assertTrue(dir.pending(first).exists())
        assertTrue(interrupted.hasStoredPcm(old))
        interrupted.indexDbOrNull()!!.close()
        val reopened = open(dir)
        reopened.saveGaps.load()
        assertTrue(reopened.saveGaps.pending.isEmpty())
        assertTrue(reopened.resume(0))
        assertTrue(reopened.clips().isEmpty())
        assertTrue(reopened.clearPending)
        val later = AudioSaveGap(first.start - 6000, first.start - 3000)
        reopened.saveGaps.failed(later.start, later.end)
        val newGapFile = gapFile.readBytes()
        File(gapFile.path + ".bak").writeBytes(oldGapFile)
        reopened.dailyJournal.append(second, 0, seconds(2, 78))
        val fresh = reopened.add(seconds(1, 36), first.start - 1000)
        reopened.retryClear()
        reopened.indexDbOrNull()!!.close()
        val next = open(dir)
        assertFalse(next.clearPending)
        next.saveGaps.load()
        assertEquals(listOf(later), next.saveGaps.pending)
        assertArrayEquals(newGapFile, gapFile.readBytes())
        assertTrue(next.resume(0))
        assertFalse(next.hasStoredPcm(old))
        assertFalse(next.hasStoredPcm(first.id))
        assertEquals(setOf(second.id, fresh), next.clips().map { it.audioClipId() }.toSet())
        assertArrayEquals(FloatArray(2 * SAMPLE_RATE) { 78 / 32768f }, next.pcm(second.id), 0f)
        assertArrayEquals(FloatArray(SAMPLE_RATE) { 36 / 32768f }, next.pcm(fresh), 0f)
    }

    @Test fun recentDeletionRetainsTheLongerStopFileSuffixAfterAnInterruptedIndexCommit() = isolated { dir ->
        val store = failingIndex(dir)
        val data = seconds(1, 7) + seconds(2, 81)
        store.dailyJournal.append(first, 0, seconds(1, 7))
        assertThrows(IOException::class.java) { store.add(data, first.start, id = first.id) }
        val until = first.start + 1500
        assertTrue(store.deleteBetween(first.start - 900_000, until))
        assertFalse(dir.resolve("${first.id}.pcm.enc").exists())
        repeat(2) {
            val reopened = open(dir)
            assertTrue(reopened.resume())
            assertEquals(until, reopened.clips().single().getLong("start"))
            assertArrayEquals(FloatArray(SAMPLE_RATE * 3 / 2) { 81 / 32768f }, reopened.pcm(first.id), 0f)
        }
    }

    @Test fun interruptedStopFileRemovalNeverPairsNewTimesWithOldSpeech() {
        for (unlinked in listOf(false, true)) isolated { dir ->
            val store = failingIndex(dir)
            val pcm = seconds(1, 3) + seconds(2, 91)
            store.dailyJournal.append(first, 0, seconds(1, 3))
            assertThrows(IOException::class.java) { store.add(pcm, first.start, id = first.id) }
            assertThrows(IOException::class.java) {
                store.dailyJournal.keepSuffix(first.id, SAMPLE_RATE, pcm) {
                    if (unlinked) store.removeAtomic(dir.resolve("${first.id}.pcm.enc"))
                    throw IOException("Interrupted before rebasing the timestamp")
                }
            }
            val retry = open(dir)
            // This deletion didn't finish. The two files must still agree about sample zero.
            assertTrue(retry.resume())
            assertEquals(first.start, retry.clips().single().getLong("start"))
            assertArrayEquals(FloatArray(pcm.size) { pcm[it] / 32768f }, retry.pcm(first.id), 0f)
            assertTrue(retry.deleteBetween(first.start - 900_000, first.start + 1000))
            assertArrayEquals(FloatArray(pcm.size) { if (it < SAMPLE_RATE) 0f else 91 / 32768f },
                open(dir).pcm(first.id), 0f)
        }
    }

    @Test fun deletionAfterAnIndexFailureErasesBothFilesEvenIfOnlyTheLastSampleOverlaps() = isolated { dir ->
        val store = failingIndex(dir)
        store.dailyJournal.append(first, 0, seconds(1, 7))
        assertTrue(runCatching { store.add(seconds(2, 7), first.start, id = first.id) }.exceptionOrNull() is IOException)
        val audio = dir.resolve("${first.id}.pcm.enc")
        assertTrue(audio.isFile)
        store.deleteBetween(first.start + 1999, first.start + 2000)
        assertFalse(audio.exists())
        assertFalse(dir.pending(first).exists())
        open(dir).apply { assertTrue(resume()); assertTrue(clips().isEmpty()) }
    }

    @Test fun ambiguousCompressedTailRequiresRetryAndCannotReturnAfterDeletion() = isolated { dir ->
        val store = failingIndex(dir)
        val from = now - 15 * 60_000L
        val block = first.copy(start = from - 1_500)
        store.dailyJournal.append(block, 0, seconds(1, 7))
        assertThrows(IOException::class.java) { store.add(seconds(2, 7), block.start, id = block.id) }
        val audio = dir.resolve("${block.id}.pcm.enc")
        val packed = audio.readBytes()
        assertTrue(packed.first().toInt() in PackedPcm.versions)
        // No version byte, an unknown version, or a damaged byte that now looks like raw PCM.
        for (bad in listOf(byteArrayOf(), packed.copyOf().apply { this[0] = 99 }, packed.copyOf().apply { this[0] = 2 })) {
            audio.writeBytes(bad)
            assertFalse(store.deleteBetween(from, now))
            assertTrue(dir.pending(block).isFile && audio.isFile)
        }
        audio.writeBytes(packed)
        assertTrue(store.deleteBetween(from, now))
        assertFalse(dir.pending(block).exists() || audio.exists())
        open(dir).apply { assertTrue(resume(0)); assertTrue(clips().isEmpty()) }
    }

    @Test fun shorteningPreviewsTheSamePendingAudioThatPruningRemoves() = isolated { dir ->
        val cutoff = now - 3 * 86_400_000L
        val store = failingIndex(dir)
        val block = first.copy(start = cutoff - 10_000)
        store.dailyJournal.append(block, 0, seconds(1, 7))
        val audio = dir.resolve("${block.id}.pcm.enc")
        assertTrue(dir.pending(block).setLastModified(cutoff + 10_000))
        fun preview() = AudioPolicy.shorteningDeletionCount(0, 3, now, store.retentionTimes().asSequence())
        assertEquals(1, preview())
        assertThrows(IOException::class.java) { store.add(seconds(2, 7), block.start, id = block.id) }
        assertTrue(audio.setLastModified(cutoff + 10_000))
        assertEquals(1, preview())
        assertTrue(dir.pending(block).isFile && audio.isFile)
        store.prune(3, now)
        assertFalse(dir.pending(block).exists() || audio.exists())
        open(dir).apply { assertTrue(resume(0)); assertTrue(clips().isEmpty()) }
    }

    @Test fun tornStopFileCannotBlockOtherRecordingsOrOverrideTheCaptureClock() = isolated { dir ->
        val store = failingIndex(dir)
        store.dailyJournal.append(first, 0, seconds(1, 7))
        assertThrows(IOException::class.java) { store.add(seconds(2, 7), first.start, id = first.id) }
        val audio = dir.resolve("${first.id}.pcm.enc")
        assertTrue(audio.readBytes().first().toInt() in PackedPcm.versions)
        RandomAccessFile(audio, "rw").use { it.setLength(12) }
        val next = open(dir)
        val later = next.add(seconds(1, 3), second.start)
        check(audio.setLastModified(second.start))
        next.deleteBetween(second.start, second.start + 1_000)
        assertFalse(next.exists(later))
        assertTrue(audio.exists() && dir.pending(first).isFile)
        val alsoLater = next.add(seconds(1, 3), second.start)
        assertFalse(next.deleteBetween(first.start + 1_500, second.start + 1_000))
        assertFalse(next.exists(alsoLater))
        assertTrue(audio.exists() && dir.pending(first).isFile)
        next.applyExplicitCleanup(first.start + 1, emptySet()) { it }
        assertFalse(audio.exists() || dir.pending(first).exists())
    }

    @Test fun partialAudioDeletionStillWithdrawsSavedTextAndReportsFailure() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        if (android.os.Build.HARDWARE != "ranchu" || !context.packageName.startsWith("top.jinso.tacit.testclear.")) return
        val app = context.applicationContext as top.jinso.tacit.TacitApp
        val runtime = AudioRuntime.get(app)
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && app.vault.syncConnection() == null)
        val dir = context.noBackupFilesDir.resolve("audio")
        val broken = dir.resolve(first.id + ".pcm.enc")
        val enabled = app.prefs.enabled(AUDIO_SOURCE)
        try {
            app.prefs.setEnabled(AUDIO_SOURCE, true)
            val good = runtime.change {
                synchronized(runtime.lock) {
                    runtime.store.dailyJournal.append(first, 0, seconds(1, 7))
                    broken.writeBytes(byteArrayOf(PackedPcm.FLAC.toByte(), 0))
                    runtime.store.add(seconds(1, 3), second.start)
                }
            }.get()
            val id = checkNotNull(app.vault.ingest(top.jinso.tacit.core.Draft(AUDIO_SOURCE, "Fixture", "Museum",
                start = second.start, end = second.start + 1_000, sourceRef = "audio:$good", method = "asr")))
            val result = assertThrows(java.util.concurrent.ExecutionException::class.java) {
                runtime.deleteSince(first.start + 1_500).get()
            }
            assertTrue(result.cause is CorruptAudioFile)
            assertFalse(runtime.store.exists(good))
            assertNull(app.vault.get(id))
            assertTrue(broken.exists() && dir.pending(first).exists())
            runtime.deleteSince(first.start).get()
            assertFalse(broken.exists() || dir.pending(first).exists())
        } finally { app.prefs.setEnabled(AUDIO_SOURCE, enabled) }
    }

    @Test fun aRetryCannotPublishANewRecordingInProgress() = isolated { dir ->
        val initial = open(dir)
        initial.dailyJournal.append(first, 0, seconds(1, 2))
        val key = dir.resolve("data-key.wrap")
        val saved = key.readBytes()
        check(key.delete())
        val next = open(dir)
        assertFalse(next.resume())
        key.writeBytes(saved)
        next.dailyJournal.append(second, 0, seconds(1, 3))
        assertTrue(next.resume())
        assertEquals(listOf(first.id), next.clips().map { it.audioClipId() })
        assertTrue(dir.pending(second).exists())
    }

    @Test fun deletedExpiredAndExplicitlyClearedPrefixesNeverReappear() = isolated { dir ->
        val store = open(dir)
        val old = first.copy(id = UUID.randomUUID().toString(), start = now - 86_400_001)
        val kept = first.copy(id = UUID.randomUUID().toString(), start = first.start - 10_000)
        for (block in listOf(old, kept, first, second)) store.dailyJournal.append(block, 0, seconds(2, 2))
        store.deleteBetween(first.start + 1000, first.start + 2000)
        val reopen = open(dir)
        reopen.resume(1)
        assertEquals(setOf(kept.id, second.id), reopen.clips().map { it.audioClipId() }.toSet())
        reopen.dailyJournal.append(first, 0, seconds(2, 2))
        reopen.applyExplicitCleanup(first.start + 1, emptySet()) { it }
        assertFalse(dir.pending(first).exists())
        reopen.dailyJournal.append(first, 0, seconds(2, 2))
        reopen.clear()
        open(dir).apply { resume(); assertTrue(clips().isEmpty()) }
        assertFalse(dir.pending(first).exists())
    }

    @Test fun aMissingWrappedKeyDoesNotMintANewOneOrDiscardPendingAudio() = isolated { dir ->
        open(dir).dailyJournal.append(first, 0, seconds(2, 2))
        val key = dir.resolve("data-key.wrap")
        val original = key.readBytes()
        check(key.delete())
        val retry = open(dir)
        retry.resume()
        assertTrue(dir.pending(first).exists())
        assertFalse(key.exists())
        key.writeBytes(original)
        open(dir).apply { resume(); assertEquals(2 * SAMPLE_RATE, pcm(first.id).size) }
    }
}
