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
        // The user's own words below the gate are not a transcription, so they take no time from these stages.
        override fun recognizeOnDevice(samples: FloatArray) = SpeechRecognition("")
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

    @Test fun failedPublicationRetriesPreparedTextWithoutInflatingInferenceTime() {
        val clip = add(21)
        val worker = AudioProcessor(store, Any(), speech, Voiceprint(floatArrayOf(1f, 0f), .8), clock = { now })
        assertThrows(java.io.IOException::class.java) {
            worker.drain({ true }) { throw java.io.IOException("synthetic store failure") }
        }
        store.reload()
        now += 370_000
        val stalled = audioTimingReport(store.clips(), now)
        assertTrue(stalled, stalled.contains("RETRY n=0 p95_ms=na primary_over5m=0 pending=1 waiting_over5m=1 oldest_ms=370000"))
        worker.drain({ true }) { assertEquals(clip.audioClipId(), it.clipId); "recovered" }
        val finished = store.clips().single().audioDurations(now)
        assertEquals(2_900L, finished[AudioStage.TRANSCRIPTION])
        assertEquals(370_000L, finished[AudioStage.RETRY])
    }

    @Test fun slowBackfillCannotBeCountedAsWaitingForUserConfirmationEvenIfADrainAborts() {
        val worker = AudioProcessor(store, Any(), speech, clock = { now })
        add(25)
        now += 30_000
        add(25)
        worker.drain({ true }) { error("waiting for consent") }
        now += 10_000
        AudioLedger(store).markMe(store.speakers().single().getString("id"))
        assertThrows(java.io.IOException::class.java) {
            worker.drain({ true }) { throw java.io.IOException("synthetic store failure") }
        }
        store.reload()
        now += 370_000
        worker.drain({ true }) { "recovered-${it.clipId}" }
        val second = store.clips().last().audioDurations(now)
        assertEquals(10_000L, second[AudioStage.CONFIRMATION])
        // Also includes 50 ms behind the first clip during speech detection.
        assertEquals(50L + 2_900L + 370_000L, second[AudioStage.QUEUE])
        assertEquals(2_900L, second[AudioStage.TRANSCRIPTION])
    }

    @Test fun reopenedWorkDoesNotChargeADownTimeToTheModelOrNextClip() {
        val stages = listOf(AudioStage.MODEL_PREPARATION, AudioStage.NEXT_CLIP,
            AudioStage.ANALYSIS, AudioStage.TRANSCRIPTION, AudioStage.CONFIRMATION)
        for (stage in stages) {
            val clip = add(1)
            clip.startAudioTiming(stage, now)
            store.saveClip(clip)
        }
        now += 3_600_000
        store.reload()
        store.clips().forEach { it.recoverAudioTiming(now) }
        now += 30_000
        for (clip in store.clips()) {
            val time = clip.audioDurations(now)
            when (clip.audioStage()) {
                AudioStage.CONFIRMATION -> assertEquals(mapOf(AudioStage.CONFIRMATION to 3_630_000L), time)
                AudioStage.NO_MODEL -> assertEquals(mapOf(AudioStage.INTERRUPTED to 3_600_000L, AudioStage.NO_MODEL to 30_000L), time)
                AudioStage.QUEUE -> assertEquals(mapOf(AudioStage.INTERRUPTED to 3_600_000L, AudioStage.QUEUE to 30_000L), time)
                else -> fail("A previous process is no longer running")
            }
        }
        val report = audioTimingReport(store.clips(), now)
        assertTrue(report.contains("NO_MODEL n=0 p95_ms=na primary_over5m=0 pending=1 waiting_over5m=0 oldest_ms=30000"))
        assertTrue(report.contains("QUEUE n=0 p95_ms=na primary_over5m=0 pending=3"))
    }

    @Test fun aTransientFailureOnTheFinalClipCanRetryWithoutAnotherRecording() {
        val clip = add(22)
        val scheduled = ArrayDeque<Long>()
        val recovery = AudioDrainRecovery { scheduled.addLast(it) }
        val p = AudioProcessor(store, Any(), speech, Voiceprint(floatArrayOf(1f, 0f), .8), clock = { now })
        var publications = 0
        fun run() {
            try {
                p.drain({ true }) {
                    if (++publications == 1) throw java.io.IOException("synthetic write unavailable")
                    "saved"
                }
                recovery.succeeded()
            } catch (e: Exception) {
                recovery.failed(e)
            }
        }
        run()
        assertEquals(0, clip.optInt(AUDIO_FAILURES))
        now += scheduled.removeFirst()
        run()
        assertEquals(2, publications)
        assertTrue(scheduled.isEmpty())
        assertEquals(AudioStage.PUBLISHED, clip.audioStage())
        assertEquals(5_000L, clip.audioDurations(now)[AudioStage.RETRY])
        assertEquals(2_900L, clip.audioDurations(now)[AudioStage.TRANSCRIPTION])
    }

    @Test fun aQueuedRetryRechecksConsentAndCannotPublishPreparedTextAfterRevocation() {
        add(22)
        val p = AudioProcessor(store, Any(), speech, clock = { now })
        p.drain({ true }) { error("no confirmed speaker") }
        val speaker = store.speakers().single().getString("id")
        AudioLedger(store).markMe(speaker)
        assertThrows(java.io.IOException::class.java) {
            p.drain({ true }) { throw java.io.IOException("publication unavailable") }
        }
        AudioLedger(store).unmarkMe(speaker)
        now += 5_000
        store.reload()
        p.drain({ true }) { error("voice authorization was revoked before retry") }
        assertEquals(AudioStage.VOICE_SAMPLE, store.clips().single().audioStage())
        assertTrue(store.transcripts().isEmpty())
    }

    @Test fun repeatedOutagesStopAndCancellationOrRevocationNeverSchedulesRecovery() {
        val delays = mutableListOf<Long>()
        val recovery = AudioDrainRecovery(delays::add)
        listOf(SecurityException(), java.util.concurrent.CancellationException(), InterruptedException(),
            AudioProcessingUnavailable(SecurityException()), OutOfMemoryError(), IllegalArgumentException())
            .forEach(recovery::failed)
        assertTrue(delays.isEmpty())
        repeat(10) { recovery.failed(AudioProcessingUnavailable(QnnRequestInterrupted())) }
        assertEquals(listOf(5_000L, 15_000L, 60_000L), delays)
        recovery.succeeded()
        recovery.failed(java.util.concurrent.TimeoutException())
        assertEquals(5_000L, delays.last())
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
