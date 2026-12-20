package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import java.util.concurrent.Executor
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Real Keystore and indexed storage, with private temporary directories and synthetic samples only. */
@RunWith(AndroidJUnit4::class)
class DailyAudioDeviceTest {
    @Test fun routedSpeakerPlaybackPausesDailyCollectionAndStoppingItLetsCollectionResume() {
        // Only the emulator. Do not interrupt a real user's media, touch volume, or open any microphone.
        assumeTrue("Synthetic speaker playback requires an Android emulator", Build.HARDWARE == "ranchu")
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val audio = app.getSystemService(AudioManager::class.java)
        check(!audio.isMusicActive) { "Another player is already using the emulator" }
        val output = MediaOutput(audio)
        val track = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
            .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setTransferMode(AudioTrack.MODE_STATIC).setBufferSizeInBytes(2 * SAMPLE_RATE).build()
        fun await(label: String, condition: () -> Boolean) {
            val until = SystemClock.elapsedRealtime() + 3_000L
            while (!condition()) {
                check(SystemClock.elapsedRealtime() < until) { label }
                SystemClock.sleep(30)
            }
        }
        try {
            output.observe(Handler(Looper.getMainLooper()))
            assertFalse(output.playingOut())
            val silence = ShortArray(SAMPLE_RATE)
            assertEquals(silence.size, track.write(silence, 0, silence.size))
            assertEquals(AudioTrack.SUCCESS, track.setLoopPoints(0, silence.size, -1))
            track.play()
            await("No media route") { track.routedDevice != null && audio.isMusicActive }
            assertEquals(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, track.routedDevice.type)
            await("No media event") { output.changed }
            assertTrue(output.playingOut())
            track.stop()
            await("Output stayed paused") { !audio.isMusicActive && !output.playingOut() }
        } finally {
            track.release()
            output.close()
        }
    }

    private fun isolated(test: (Context) -> Unit) {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val dir = File(app.noBackupFilesDir, "daily-audio-${UUID.randomUUID()}")
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir() = dir.apply { mkdirs() } }
        try { test(context) } finally { dir.deleteRecursively() }
    }

    private val speech = object : SpeechEngine {
        override fun segments(pcm: FloatArray): List<VoiceSegment> {
            val speaker = if (pcm.first() > .5f) floatArrayOf(1f, 0f) else floatArrayOf(0f, 1f)
            return listOf(VoiceSegment(0, pcm.copyOf(), speaker))
        }
        override fun transcribe(samples: FloatArray) = "测试文本"
    }
    private val me = Voiceprint(floatArrayOf(1f, 0f), .80)

    @Test fun restartWhileDiskIsBusyKeeps37SecondsWithoutSendingTheFirstSession() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val writes = PendingAudioWrites()
        val waiting = ArrayDeque<Runnable>()
        val worker = Executor { waiting.addLast(it) }
        var session = CaptureSession()
        var now = System.currentTimeMillis() - 300_000
        val mic = DailyAudioBuffer({}, { samples, time, run, frame, _ ->
            val owner = session
            writes.enqueuePcm(worker, run, time, samples, owner, { session }, {}, checkNotNull(writes.reserve())) { block ->
                store.add(block, time, captureRun = run, firstFrame = frame, dailySession = owner.dailyId,
                    initialStage = AudioStage.QUEUE)
            }
        }, {})
        fun seconds(n: Int, value: Int) {
            val block = ShortArray(SAMPLE_RATE) { value.toShort() }
            repeat(n) {
                now += 1_000
                mic.append(block, block.size, now)
                mic.checkpoint()
            }
        }
        seconds(37, 7_000)
        mic.finish()
        session = session.next()
        now += 120_000
        seconds(24, 20_000)
        mic.finish()
        assertTrue(store.clips().isEmpty())
        writes.saveOne()
        while (waiting.isNotEmpty()) waiting.removeFirst().run()

        val disk = EncryptedAudioStore(context)
        assertEquals(listOf(30, 7, 24), disk.clips().map { it.getInt("samples") / SAMPLE_RATE })
        val first = disk.clips().first()
        val last = disk.clips().last()
        assertNotEquals(first.getString("dailySession"), last.getString("dailySession"))
        assertTrue(disk.pcm(first.audioClipId()).all { it == 7_000 / 32768f })
        val published = mutableListOf<String>()
        AudioProcessor(disk, Any(), speech, me).drain({ true }) { published += it.clipId; "record" }
        assertEquals(listOf(last.audioClipId()), published)
        assertEquals(2, AudioLedger(EncryptedAudioStore(context)).listConversations().size)
    }

    @Test fun interruptedDailyRecognitionStaysPlayableUntilItsRealRetentionBoundary() = isolated { context ->
        val t = System.currentTimeMillis() - 70_000
        val store = EncryptedAudioStore(context)
        val mic = DailyAudioBuffer({}, { samples, time, run, frame, _ ->
            store.add(samples, time, captureRun = run, firstFrame = frame,
                dailySession = "fixture", initialStage = AudioStage.QUEUE)
        }, {})
        val valid = ShortArray(29 * SAMPLE_RATE) { 20_000 }
        mic.append(valid, valid.size, t + 29_000)
        mic.checkpoint()
        mic.append(ShortArray(SAMPLE_RATE) { 9_000 }, SAMPLE_RATE, t + 30_000)
        mic.interrupt()
        val empty = object : SpeechEngine by speech {
            override fun transcribe(samples: FloatArray) = "。"
            override fun recognize(samples: FloatArray) = SpeechRecognition("。")
        }
        AudioProcessor(store, Any(), empty, me).drain({ true }) { error("No readable words") }
        val reopened = EncryptedAudioStore(context)
        val row = AudioLedger(reopened).listConversations(me).single()
        assertEquals(UntranscribedInfo.State.NO_WORDS, row.untranscribedInfo?.state)
        val clip = row.untranscribedClipIds.single()
        assertArrayEquals(FloatArray(29 * SAMPLE_RATE) { 20_000 / 32768f }, reopened.pcm(clip), 0f)
        assertTrue(AudioLedger(reopened).conversationAudioAvailable(row.id))
        AudioProcessor(reopened, Any(), speech, me).drain({ true }) { error("No automatic repeat") }
        val limit = t + 7 * 86_400_000L
        reopened.prune(7, limit)
        assertTrue(reopened.exists(clip))
        reopened.prune(7, limit + 1)
        assertFalse(EncryptedAudioStore(context).exists(clip))
        assertTrue(AudioLedger(EncryptedAudioStore(context)).listConversations().isEmpty())
    }

    @Test fun gapNoticeIsEncryptedSurvivesRecoveryAndFollowsLocalCleanup() = isolated { context ->
        fun reopen() = EncryptedAudioStore(context).apply { saveGaps.load() }
        val start = System.currentTimeMillis() - 90_000
        val first = reopen()
        first.saveGaps.failed(start, start + 30_000)
        first.saveGaps.failed(start + 30_000, start + 37_000)
        val file = File(context.noBackupFilesDir, "audio/save-gaps.enc")
        assertFalse(file.readBytes().decodeToString().contains(start.toString()))
        val other = first.add(ShortArray(SAMPLE_RATE) { 42 }, start + 80_000)
        val reopened = reopen()
        assertEquals(listOf(AudioSaveGap(start, start + 37_000)), reopened.saveGaps.pending)
        reopened.deleteBetween(start, start + 37_000)
        assertFalse(file.exists())
        assertTrue(reopen().exists(other))
        reopened.saveGaps.failed(start + 40_000, start + 50_000)
        reopened.clear()
        assertTrue(reopen().saveGaps.pending.isEmpty())
        assertFalse(file.exists())
    }

    @Test fun aFailedIndexCommitCannotEnterTheLiveQueueOrHideAfterASecondSuccessfulWrite() = isolated { context ->
        val dir = File(context.noBackupFilesDir, "audio")
        var failWrite = false
        val store = EncryptedAudioStore(dir, ::openAudioKeystoreKey, openIndex = { file, key, building ->
            val db = SqlCipherAudioIndex.open(file, key, rollbackJournal = building)
            object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    if (failWrite && change.clips.isNotEmpty()) throw java.io.IOException("Synthetic full volume")
                    db.write(change)
                }
            }
        })
        assertTrue(store.clips().isEmpty())
        val start = System.currentTimeMillis() - 90_000
        val blocked = UUID.randomUUID().toString()
        failWrite = true
        val failure = runCatching { store.add(ShortArray(SAMPLE_RATE) { 123 }, start, id = blocked) }.exceptionOrNull()
        assertTrue(failure is java.io.IOException)
        assertTrue(store.clips().isEmpty())
        failWrite = false
        val saved = store.add(ShortArray(SAMPLE_RATE) { 456 }, start + 60_000)
        assertEquals(listOf(saved), store.clips().map { it.audioClipId() })
        assertEquals(listOf(saved), EncryptedAudioStore(context).clips().map { it.audioClipId() })
        // Retention for an unindexed file follows the file timestamp, including its last allowed instant.
        val file = File(dir, "$blocked.pcm.enc")
        assertTrue(file.exists())
        val limit = file.lastModified() + 86_400_000
        store.prune(1, limit)
        assertTrue(file.exists())
        store.prune(1, limit + 1)
        assertFalse(file.exists())
    }
}
