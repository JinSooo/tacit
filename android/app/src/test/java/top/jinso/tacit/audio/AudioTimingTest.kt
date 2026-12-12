package top.jinso.tacit.audio

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.UntranscribedConversationTest.FakeAudioStore
import top.jinso.tacit.data.OperationJournal

class AudioTimingTest {
    private var now = 1_000_000L
    private val store = FakeAudioStore()
    private val speech = object : SpeechEngine {
        override fun segments(pcm: FloatArray): List<VoiceSegment> {
            now += 50
            return listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
        }
        override fun transcribe(samples: FloatArray): String {
            now += 2_900
            return "模型船需要两只帆。"
        }
    }
    private fun add(seconds: Int): JSONObject {
        val id = store.addClip(now, FloatArray(SAMPLE_RATE * seconds))
        return store.clips().first { it.audioClipId() == id }.also {
            it.startAudioTiming(AudioStage.QUEUE, now)
            store.saveClip(it)
        }
    }

    @Test fun aLongConfirmationWaitIsNotTranscriptionTimeOrATimeout() {
        val p = AudioProcessor(store, Any(), speech, clock = { now })
        add(25)
        p.drain({ true }) { error("no confirmed voice") }
        assertEquals(AudioStage.VOICE_SAMPLE, store.clips().single().audioStage())
        now += 30_000
        add(23)
        p.drain({ true }) { error("not confirmed yet") }
        store.reload()
        assertTrue(store.clips().all { it.audioStage() == AudioStage.CONFIRMATION })
        now += 77 * 60_000
        AudioLedger(store).markMe(store.speakers().single().getString("id"))
        val output = mutableListOf<AudioPublication>()
        p.drain({ true }) { output += it; "item-${output.size}" }
        store.reload()
        assertEquals(2, output.size)
        val second = store.clips().last().audioDurations(now)
        assertEquals(77 * 60_000L, second[AudioStage.CONFIRMATION])
        assertEquals(2_900L, second[AudioStage.QUEUE])
        assertEquals(2_900L, second[AudioStage.TRANSCRIPTION])
        val report = audioTimingReport(store.clips(), now)
        assertTrue(report.contains("CONFIRMATION n=2 p95_ms=4620000 primary_over5m=2"))
        assertFalse(report.contains("模型船"))
        assertFalse(report.contains(output.first().clipId))
    }

    @Test fun presenceGateIsSeparateFromModelAndRetryWaits() {
        val first = add(10)
        first.startAudioTiming(AudioStage.NO_MODEL, now)
        now += 3_000
        first.moveAudioStage(AudioStage.MODEL_PREPARATION, now)
        now += 60_000
        val voice = Voiceprint(floatArrayOf(1f, 0f), .8)
        AudioProcessor(store, Any(), speech, voice, clock = { now }).drain({ true }) { error("only ten seconds") }
        assertEquals(AudioStage.PRESENCE, first.audioStage())
        now += 360_000
        add(12)
        var bad = true
        val flaky = object : SpeechEngine by speech {
            override fun recognize(samples: FloatArray): SpeechRecognition {
                if (bad) {
                    bad = false
                    throw IllegalArgumentException("synthetic retry")
                }
                return speech.recognize(samples)
            }
        }
        val p = AudioProcessor(store, Any(), flaky, voice, clock = { now })
        p.drain({ true }) { "other" }
        assertEquals(AudioStage.RETRY, first.audioStage())
        now += 5_000
        p.drain({ true }) { "first" }
        val times = first.audioDurations(now)
        assertEquals(3_000L, times[AudioStage.NO_MODEL])
        assertEquals(60_000L, times[AudioStage.MODEL_PREPARATION])
        assertEquals(360_050L, times[AudioStage.PRESENCE])
        assertEquals(7_900L, times[AudioStage.RETRY])
        assertEquals(AudioStage.PUBLISHED, first.audioStage())
    }

    @Test fun oldOrClockReversedClipsDoNotInventDurations() {
        val legacy = JSONObject()
        assertFalse(legacy.moveAudioStage(AudioStage.TRANSCRIPTION, now))
        val current = add(1)
        current.moveAudioStage(AudioStage.NEXT_CLIP, now - 100)
        assertTrue(current.audioDurations(now).isEmpty())
        assertTrue(audioTimingReport(listOf(current, legacy), now).contains("pending=0"))
    }

    @Test fun knownUploadDelayIsNotSubtractedFromEarlySendOrFromDeliveryTime() {
        val journal = OperationJournal(null, "fixture", now)
        journal.uploadQueued("clip", audio = true)
        journal.uploadQueued("unrelated")
        journal.advance(now + 5_000)
        journal.uploadAttempts(listOf("clip", "unrelated"))
        val next = OperationJournal(JSONObject(journal.snapshot().toString()), "fixture", now + 5_900)
        next.uploadReceipt(listOf("clip", "unrelated"), emptySet(), 2, 0)
        assertEquals(listOf(5_000L to 900L), next.audioUploadTimes())
        assertEquals("audio uploads n=1 initial_delay_ms=30000 queue_p95_ms=5000 send_to_receipt_p95_ms=900",
            audioUploadReport(next.audioUploadTimes()))
        assertFalse(next.batch()!!.body().toString().contains("audioQueued"))
    }
}
