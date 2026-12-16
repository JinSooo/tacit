package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.UntranscribedConversationTest.FakeAudioStore
import java.util.concurrent.Executor

class AudioBacklogTest {
    private val disk = FakeAudioStore()
    private val writes = PendingAudioWrites()
    private val work = ArrayDeque<Runnable>()
    private val worker = Executor { work.addLast(it) }
    private val voice = Voiceprint(floatArrayOf(1f, 0f), .8)
    private var now = 1_800_000_000_000L

    @Test fun aRapidRestartKeepsAll37SecondsButClearRevokesUnwrittenAudio() {
        var current = CaptureSession()
        val saved = mutableListOf<Pair<String, Int>>()
        fun record(run: String) {
            val captured = current
            for (seconds in listOf(30, 7)) {
                val block = ShortArray(SAMPLE_RATE * seconds) { seconds.toShort() }
                writes.enqueuePcm(worker, run, now, block, captured, { current }, {}) { pcm ->
                    check(pcm.all { it == seconds.toShort() })
                    saved += captured.dailyId to pcm.size
                }
                block.fill(0)
                now += seconds * 1000
            }
        }
        record("first")
        val first = current.dailyId
        current = current.next()
        assertNotEquals(first, current.dailyId)
        writes.saveOne() // A busy ASR pass helps with the first clip. The tail is still queued.
        current = current.separateCall()
        while (work.isNotEmpty()) work.removeFirst().run()
        assertEquals(listOf(first to SAMPLE_RATE * 30, first to SAMPLE_RATE * 7), saved)

        record("clear")
        current = current.next(discard = true).next()
        while (work.isNotEmpty()) work.removeFirst().run()
        assertEquals(37 * SAMPLE_RATE, saved.sumOf { it.second })
    }

    @Test fun newCapturesReachDiskWhileTheSameWorkerTranscribesAHistoricalBacklog() {
        // 31 eligible files at 12 s each. A new complete file arrives every 30 s on the microphone.
        val retained = List(31) { disk.addClip(now + it * 30_000, FloatArray(SAMPLE_RATE)) }
        now += 31 * 30_000
        var next = now + 30_000
        val lag = mutableListOf<Long>()
        val saved = mutableListOf<String>()
        val published = mutableListOf<String>()
        var wakeups = 0
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), voice.vector))
            override fun transcribe(samples: FloatArray): String {
                val end = now + 12_000
                if (next <= end) {
                    val captured = next
                    next += 30_000
                    now = captured
                    writes.enqueue(worker, "stream", captured - 30_000, 1, { wakeups++ }) {
                        lag += now - captured
                        saved += disk.addClip(captured - 30_000, FloatArray(SAMPLE_RATE * 30))
                    }
                }
                now = end
                return "虚构的样本。"
            }
        }
        val p = AudioProcessor(disk, Any(), speech, voice, pendingWrites = writes, clock = { now })
        p.drain({ true }) { published += it.clipId; "published-" + it.clipId }
        // Reopen before the next queued task can run. Only durable work survives.
        disk.reload()
        val durable = disk.clips().count { it.audioClipId() in saved }
        while (work.isNotEmpty()) work.removeFirst().run()
        assertEquals(retained, published)
        assertEquals(12, wakeups)
        assertEquals(12, saved.distinct().size)
        assertEquals(6_000L, lag.max())
        assertEquals(12, durable)
    }

    @Test fun startingCaptureDuringTranscriptionRechecksRevokedVoiceConsent() = restartCapture(revoke = true)
    @Test fun startingCaptureDuringTranscriptionWakesItWithoutAnotherFile() = restartCapture(revoke = false)

    private fun restartCapture(revoke: Boolean) {
        val id = disk.addClip(now, FloatArray(SAMPLE_RATE * 22))
        val drains = AudioDrainQueue()
        var generation = 0L
        var attempts = 0
        val published = mutableListOf<String>()
        lateinit var schedule: () -> Unit
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), voice.vector))
            override fun transcribe(samples: FloatArray): String {
                if (++attempts == 1) {
                    generation++
                    schedule()
                }
                schedule() // Repeated same-generation requests cannot create an endless loop.
                now += 3_000
                return "合成对话。"
            }
        }
        val processor = AudioProcessor(disk, Any(), speech, clock = { now })
        processor.drain({ true }) { error("no voice confirmation yet") }
        val speaker = disk.speakers().single().getString("id")
        AudioLedger(disk).markMe(speaker)
        schedule = {
            if (drains.request(generation)) worker.execute {
                val token = generation
                try {
                    processor.drain({ token == generation }) { published += it.clipId; "record" }
                } finally {
                    if (drains.finish(token)) schedule()
                }
            }
        }
        schedule()
        work.removeFirst().run()
        assertTrue(published.isEmpty())
        assertTrue(disk.clips().single().getBoolean("analyzed"))
        if (revoke) AudioLedger(disk).unmarkMe(speaker)
        work.removeFirst().run()
        assertEquals(if (revoke) emptyList() else listOf(id), published)
        assertEquals(if (revoke) 1 else 2, attempts)
        assertTrue(work.isEmpty())
    }

    @Test fun aModelLoadOutageRecoversTheEntireQueueWithoutChargingAnyClip() {
        val ids = List(4) { disk.addClip(now + it * 30_000, FloatArray(SAMPLE_RATE * 21)) }
        disk.clips().forEach {
            it.startAudioTiming(AudioStage.QUEUE, it.getLong("start") + 21_000)
            disk.saveClip(it)
        }
        now += 6 * 60 * 60_000
        val start = now
        var failedLoads = 0
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), voice.vector))
            override fun transcribe(samples: FloatArray): String {
                if (failedLoads < 3) {
                    failedLoads++
                    throw AudioProcessingUnavailable(IllegalStateException("synthetic session unavailable"))
                }
                return "合成的修订记录。"
            }
        }
        val published = mutableListOf<String>()
        val recovery = AudioDrainRecovery { delay -> worker.execute { now += delay } }
        val processor = AudioProcessor(disk, Any(), speech, voice, pendingWrites = writes, clock = { now })
        repeat(3) {
            val error = assertThrows(AudioProcessingUnavailable::class.java) {
                processor.drain({ true }) { error("an unavailable session cannot publish") }
            }
            recovery.failed(error)
            disk.reload()
            assertTrue(disk.clips().all { it.getBoolean("analyzed") && it.optInt(AUDIO_FAILURES) == 0 })
            work.removeFirst().run()
        }
        assertEquals(80_000L, now - start)
        processor.drain({ true }) { published += it.clipId; "ready-" + it.clipId }
        recovery.succeeded()
        disk.reload()
        processor.drain({ true }) { error("a published clip was replayed") }
        assertEquals(ids, published)
        assertEquals(80_000L, disk.clips().first().audioDurations(now)[AudioStage.RETRY])
        assertEquals(6 * 60 * 60_000L - 111_000L + 80_000L,
            disk.clips().last().audioDurations(now)[AudioStage.QUEUE])
        assertTrue(work.isEmpty())
    }
}
