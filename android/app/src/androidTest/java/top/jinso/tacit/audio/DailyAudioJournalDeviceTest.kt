package top.jinso.tacit.audio

import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.UUID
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
