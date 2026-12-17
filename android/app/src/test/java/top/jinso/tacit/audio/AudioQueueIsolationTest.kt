package top.jinso.tacit.audio

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.UntranscribedConversationTest.FakeAudioStore
import java.io.IOException
import java.util.concurrent.TimeoutException

class AudioQueueIsolationTest {
    private val me = Voiceprint(floatArrayOf(1f, 0f), .8)
    private val start = 1_000_000L

    private class SyntheticSpeech(
        private val analyze: (Float) -> Unit = {},
        private val decode: (Float) -> String = { "transcript" },
        private val streaming: Boolean = false,
        private val wrapDetector: (SpeechDetector) -> SpeechDetector = { it },
        private val embed: (Float) -> Unit = {},
    ) : SpeechEngine {
        var releases = 0
        override fun segments(pcm: FloatArray): List<VoiceSegment> {
            analyze(pcm.first())
            return listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
        }

        /** Stays on the phone. [decode] stands for the engine that may upload. */
        override fun recognizeOnDevice(samples: FloatArray) = SpeechRecognition("own words")

        override fun detector() = if (streaming) wrapDetector(SampleSpeechDetector()) else null
        override fun embedding(samples: FloatArray): FloatArray {
            embed(samples.first())
            return floatArrayOf(1f, 0f)
        }
        override fun transcribe(samples: FloatArray) = decode(samples.first())
        override fun finishTranscription() { releases++ }
    }

    private fun FakeAudioStore.add(offset: Long, level: Float, seconds: Int = 2) =
        addClip(start + offset, FloatArray(seconds * SAMPLE_RATE) { level })

    private fun FakeAudioStore.clipAt(id: String): JSONObject = clips().single { it.audioClipId() == id }

    @Test fun aCallWithRetainedSpeechButNoReadableTextCanStillBeFoundWithoutSendingItTwice() {
        val store = FakeAudioStore()
        val app = CallApp("test.meeting", 10020, "Conference", 1)
        val run = CallRun(app)
        fun record(time: Long, level: Float, call: CallRun) = store.add(time, level).also {
            store.saveClip(store.clipAt(it).put("captureRun", call.id).also(call::stamp))
        }
        val empty = record(0, .1f, run)
        val other = CallRun(app)
        val filler = record(4_000, .2f, other)
        val text = record(8_000, .3f, other)
        val withdrawn = record(12_000, .4f, CallRun(app))
        var attempts = 0
        val processor = AudioProcessor(store, Any(), SyntheticSpeech(decode = { level ->
            attempts++
            if (level < .3f) "。" else "meeting"
        }))
        store.saveCallOutcome(run, CallLevels.PlaybackOnly)
        processor.drain({ true }) { if (it.clipId == withdrawn) null else "text" }
        processor.drain({ true }) { fail("Recognition finished already"); null }
        assertEquals(4, attempts)
        val ledger = AudioLedger(store)
        val rows = ledger.listConversations()
        val missing = rows.single { it.hasUntranscribedClips }
        assertTrue(missing.callWithoutText)
        assertEquals(listOf(empty), missing.untranscribedClipIds)
        assertTrue(missing.untranscribedAudioAvailable)
        assertTrue(ledger.conversationAudioAvailable(missing.id))
        assertFalse(missing.transcribePending)
        assertFalse(missing.userConfirmed)
        assertEquals(CallAudioWarning.NoMicrophone, missing.callWarning)
        assertEquals(listOf("text"), rows.single { filler in it.clipIds && text in it.clipIds }.recordIds)
        assertFalse(rows.single { withdrawn in it.clipIds }.hasUntranscribedClips)
    }

    @Test fun aNewListeningMeetingPublishesWithoutEnrollingMeAndNeverAuthorizesAdjacentOrLegacyClips() {
        for (voice in listOf(null, me)) {
            val store = FakeAudioStore()
            val app = CallApp("test.meeting", 10020, "Conference", 1)
            val daily = store.add(0, .1f)
            val old = store.add(4_000, .2f)
            store.saveClip(store.clipAt(old).put("meeting", "test.meeting/legacy").put("captureRun", "legacy"))
            val run = CallRun(app)
            val call = store.add(8_000, .3f)
            store.saveClip(store.clipAt(call).put("captureRun", run.id).also(run::stamp))
            val following = store.add(12_000, .4f)
            val imported = store.add(16_000, .5f)
            store.saveClip(store.clipAt(imported).put("origin", "import:example").put("captureRun", run.id)
                .put("meeting", run.meeting).put("callTranscription", true))

            val sent = mutableListOf<Float>()
            val published = mutableListOf<String>()
            val speech = SyntheticSpeech(decode = { sent += it; "meeting" })
            val processor = AudioProcessor(store, Any(), speech, voice)
            processor.drain({ false }) { error("Paused") }
            assertTrue(sent.isEmpty())
            processor.drain({ true }) { published += it.clipId; "record" }
            assertEquals(listOf(.3f), sent)
            assertEquals(listOf(call), published)
            val ledger = AudioLedger(store)
            assertFalse(ledger.isClipConfirmed(store.clipAt(call)))
            assertFalse(ledger.eligible(store.clipAt(call), false))
            for (id in listOf(old, daily, following, imported)) assertFalse(ledger.eligible(store.clipAt(id), true, voice))
            store.saveCallOutcome(run, CallLevels.PlaybackOnly)
            val scenes = ledger.listConversations()
            assertEquals(CallAudioWarning.NoMicrophone, scenes.single { call in it.clipIds }.callWarning)
            assertTrue(scenes.filter { call !in it.clipIds }.all { it.callWarning == null })
            val scene = scenes.single { call in it.clipIds }
            assertEquals(CallAudioWarning.NoMicrophone, store.conversation(scene.id)?.callWarning())
        }
    }

    private fun confirm(store: FakeAudioStore, speech: SpeechEngine): Map<String, String> {
        AudioProcessor(store, Any(), speech).drain({ true }) { error("No transcription consent yet") }
        val ledger = AudioLedger(store)
        return buildMap {
            for (conversation in ledger.listConversations()) {
                val ids = ledger.confirmConversation(conversation.id, conversation.untranscribedClipIds.toSet())
                ids.forEach { put(it, conversation.id) }
            }
        }
    }

    @Test fun badAnalysisDoesNotBlockTwoGoodClipsInTheSameDrain() {
        val store = FakeAudioStore()
        val bad = store.add(0, .1f)
        val first = store.add(40_000, .2f, seconds = 12)
        val second = store.add(80_000, .3f, seconds = 12)
        val speech = SyntheticSpeech(analyze = { require(it != .1f) { "Invalid synthetic samples" } })
        val published = mutableListOf<String>()
        val retry = mutableListOf<Boolean>()

        AudioProcessor(store, Any(), speech, me, onClipFailure = retry::add).drain({ true }) {
            published += it.clipId
            "rec:${it.clipId}"
        }

        assertEquals(listOf(first, second), published)
        assertEquals(listOf(true), retry)
        assertEquals(1, store.clipAt(bad).getInt(AUDIO_FAILURES))
        assertTrue(store.exists(bad))
    }

    @Test fun unreadablePcmInAStreamingRunPreservesTheGoodClipsOnBothSides() {
        val backing = FakeAudioStore()
        val first = backing.addClip(start, FloatArray(30 * SAMPLE_RATE) { if (it >= 18 * SAMPLE_RATE) .2f else 0f })
        val bad = backing.add(30_000, .1f, seconds = 30)
        val second = backing.addClip(start + 60_000, FloatArray(30 * SAMPLE_RATE) { if (it < 12 * SAMPLE_RATE) .3f else 0f })
        for (clip in backing.clips()) backing.saveClip(clip.put("captureRun", "synthetic-capture"))
        val store = object : AudioStore by backing {
            override fun pcm(id: String): FloatArray {
                if (id == bad) throw CorruptAudioFile()
                return backing.pcm(id)
            }
        }
        val published = mutableListOf<String>()

        AudioProcessor(store, Any(), SyntheticSpeech(streaming = true), me).drain({ true }) {
            published += it.clipId
            "rec:${it.clipId}"
        }

        assertEquals(listOf(first, second), published)
        assertEquals(1, backing.clipAt(bad).getInt(AUDIO_FAILURES))
        assertTrue(backing.exists(bad))
    }

    @Test fun streamingVadAcceptAndFlushFailuresChargeOnlyTheBadClipAndKeepDraining() {
        for (failOnFlush in listOf(false, true)) {
            for (environment in listOf(false, true)) {
                val store = FakeAudioStore()
                val bad = store.add(0, .1f)
                val good = store.add(40_000, .2f)
                store.saveClip(store.clipAt(bad).put("captureRun", "fictional-bad-run"))
                store.saveClip(store.clipAt(good).put("captureRun", "fictional-good-run"))
                val stage = if (failOnFlush) "flush" else "accept"
                val failure = if (environment) IOException("VAD $stage unavailable")
                    else IllegalStateException("VAD $stage failure")
                val speech = SyntheticSpeech(streaming = true, wrapDetector = { detector ->
                    object : SpeechDetector by detector {
                        private var badInput = false

                        override fun accept(frame: FloatArray) {
                            if (frame[0] == .1f) badInput = true
                            if (badInput && !failOnFlush) throw failure
                            detector.accept(frame)
                        }

                        override fun flush() {
                            if (badInput && failOnFlush) throw failure
                            detector.flush()
                        }
                    }
                })
                fun drain() = AudioProcessor(store, Any(), speech).drain({ true }) { error("No consent") }

                if (environment) {
                    assertSame(failure, assertThrows(IOException::class.java) { drain() })
                    assertEquals(0, store.clipAt(bad).optInt(AUDIO_FAILURES))
                    assertFalse(store.clipAt(good).getBoolean("analyzed"))
                } else {
                    drain()
                    assertEquals(1, store.clipAt(bad).optInt(AUDIO_FAILURES))
                    assertFalse(store.clipAt(bad).getBoolean("analyzed"))
                    assertTrue(store.clipAt(good).getBoolean("analyzed"))
                    assertFalse(store.clipAt(good).has(AUDIO_FAILURES))
                }
            }
        }
    }

    @Test fun failedStreamingOwnerLeavesTheSuccessorAndItsSpeechAvailableForTheNextDrain() {
        for (failures in listOf(1, 3)) {
            val store = FakeAudioStore()
            val block = 30 * SAMPLE_RATE
            val owner = store.addClip(start, FloatArray(block).apply {
                fill(.1f, SAMPLE_RATE, 2 * SAMPLE_RATE)
                fill(.2f, block - 4800)
            })
            val tail = store.addClip(start + 30_000, FloatArray(block).apply {
                fill(.3f, 0, 4800)
                fill(.4f, SAMPLE_RATE, 2 * SAMPLE_RATE)
            })
            for (clip in store.clips()) store.saveClip(clip.put("captureRun", "fictional-shared-run"))
            var remainingFailures = failures
            val speech = SyntheticSpeech(streaming = true, embed = {
                if (it == .1f && remainingFailures > 0) {
                    remainingFailures--
                    throw IllegalArgumentException("Synthetic voice embedding failed")
                }
            })
            fun drain() = AudioProcessor(store, Any(), speech).drain({ true }) { error("No consent") }

            repeat(failures) { attempt ->
                drain()
                assertEquals(attempt + 1, store.clipAt(owner).getInt(AUDIO_FAILURES))
                assertFalse("The owner must be analyzed again", store.clipAt(owner).getBoolean("analyzed"))
                assertFalse("The successor must keep its pending analysis", store.clipAt(tail).getBoolean("analyzed"))
                assertEquals(.2f, store.pcm(owner).last(), 0f)
                assertEquals(.3f, store.pcm(tail).first(), 0f)
            }

            drain()
            assertTrue(store.clipAt(tail).getBoolean("analyzed"))
            if (failures == 1) {
                val joined = store.clipAt(owner).getJSONArray("utterances").getJSONObject(1)
                assertEquals(AudioContinuation(tail, 4800), joined.audioContinuation())
                assertEquals(AudioContinuation(owner, 4800), store.clipAt(tail).audioContinuation("previousAudio"))
            } else {
                assertTrue(store.clipAt(owner).audioRetryExhausted())
                val survivingSpeech = store.clipAt(tail).getJSONArray("utterances").getJSONObject(0)
                assertEquals(SAMPLE_RATE, survivingSpeech.getInt("start"))
            }
        }
    }

    @Test fun exhaustedManualClipRunsOncePerExplicitRetry() {
        val store = FakeAudioStore()
        val id = store.add(0, .1f)
        var reject = true
        var calls = 0
        val speech = SyntheticSpeech(decode = {
            calls++
            check(!reject) { "ASR rejects the synthetic clip" }
            "recovered transcription"
        })
        val conversation = confirm(store, speech).getValue(id)
        val ledger = AudioLedger(store)
        val retry = mutableListOf<Boolean>()
        val processor = AudioProcessor(store, Any(), speech, onClipFailure = retry::add)
        val published = mutableListOf<String>()
        fun process() = processor.drain({ true }) { published += it.clipId; "rec:${it.clipId}" }

        repeat(4) { process() }
        assertEquals(3, calls)
        assertEquals(listOf(true, true, false), retry)
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[conversation])
        assertEquals(setOf(id), ledger.retryConfirmedClips(conversation, recordingEnabled = true))
        process()
        process()
        assertEquals(4, calls)
        assertEquals(4, store.clipAt(id).getInt(AUDIO_FAILURES))
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[conversation])

        reject = false
        ledger.retryConfirmedClips(conversation, recordingEnabled = true)
        process()
        assertEquals(5, calls)
        assertEquals(listOf(id), published)
        assertFalse(store.clipAt(id).has(AUDIO_FAILURES))
        assertFalse(store.clipAt(id).has(AUDIO_RETRY_REQUESTED))
        assertTrue(store.exists(id))
    }

    @Test fun exhaustedAnalysisCanBeRetriedWithoutAuthorizingTranscription() {
        val store = FakeAudioStore()
        val id = store.add(0, .1f)
        var reject = true
        val speech = SyntheticSpeech(analyze = { require(!reject) { "Invalid synthetic audio" } })
        val processor = AudioProcessor(store, Any(), speech)
        val ledger = AudioLedger(store)
        repeat(3) { processor.drain({ true }) { error("Failed audio cannot publish") } }

        val failure = ledger.listConversations().single()
        assertEquals(id, failure.id)
        assertTrue(failure.transcribePending)
        assertFalse(failure.untranscribedAudioAvailable)
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[failure.id])
        val paused = assertThrows(AudioRetryRejected::class.java) {
            ledger.retryConfirmedClips(failure.id, recordingEnabled = false)
        }
        assertEquals(R.string.recording_disabled, paused.messageId)
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[failure.id])
        assertFalse(store.clipAt(id).optBoolean(AUDIO_RETRY_REQUESTED))
        assertEquals(setOf(id), ledger.retryConfirmedClips(failure.id, recordingEnabled = true))

        reject = false
        processor.drain({ true }) { error("Retrying analysis cannot authorize transcription") }
        assertTrue(store.clipAt(id).getBoolean("analyzed"))
        assertTrue(ledger.pendingTranscriptionStatuses().isEmpty())
        assertFalse(ledger.listConversations().single().userConfirmed)
    }

    @Test fun exhaustedAutomaticTranscriptionCanRetryUnderItsOriginalVoicePolicy() {
        val store = FakeAudioStore()
        val id = store.add(0, .1f, seconds = 24)
        var reject = true
        val speech = SyntheticSpeech(decode = {
            check(!reject) { "ASR rejects this particular clip" }
            "transcript"
        })
        val processor = AudioProcessor(store, Any(), speech, me)
        val ledger = AudioLedger(store)
        repeat(3) { processor.drain({ true }) { error("Failed audio cannot publish") } }
        val conversation = ledger.listConversations().single()
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[conversation.id])
        assertTrue(conversation.transcribePending)
        assertFalse(conversation.userConfirmed)
        val needsVoice = assertThrows(AudioRetryRejected::class.java) {
            ledger.retryConfirmedClips(conversation.id, recordingEnabled = true)
        }
        assertEquals(R.string.untranscribed_retry_needs_voice, needsVoice.messageId)

        assertEquals(setOf(id), ledger.retryConfirmedClips(conversation.id, recordingEnabled = true, mac = me))
        reject = false
        val published = mutableListOf<String>()
        processor.drain({ true }) { published += it.clipId; "rec:${it.clipId}" }
        assertEquals(listOf(id), published)
        assertFalse(ledger.listConversations().single().userConfirmed)
    }

    @Test fun pausedAutomaticRetryReportsRecordingOffAndKeepsTheFailureUnqueued() {
        val store = FakeAudioStore()
        val id = store.add(0, .1f, seconds = 24)
        val speech = SyntheticSpeech(decode = { error("Synthetic transcription failed") })
        val processor = AudioProcessor(store, Any(), speech, me)
        val ledger = AudioLedger(store)
        repeat(3) { processor.drain({ true }) { error("Failed audio cannot publish") } }
        val conversation = ledger.listConversations().single()
        assertEquals(3, store.clipAt(id).getInt(AUDIO_FAILURES))
        assertTrue(conversation.transcribePending)
        assertFalse(conversation.userConfirmed)

        val paused = assertThrows(AudioRetryRejected::class.java) {
            ledger.retryConfirmedClips(conversation.id, recordingEnabled = false, mac = me)
        }
        assertEquals(R.string.recording_disabled, paused.messageId)
        val modelMissing = assertThrows(AudioRetryRejected::class.java) {
            ledger.retryConfirmedClips(conversation.id, recordingEnabled = true, modelsReady = false, mac = me)
        }
        assertEquals(R.string.recording_models_missing, modelMissing.messageId)
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[conversation.id])
        assertFalse(store.clipAt(id).optBoolean(AUDIO_RETRY_REQUESTED))
        assertTrue(store.exists(id))

        store.dropPcm(id)
        val expired = assertThrows(AudioRetryRejected::class.java) {
            ledger.retryConfirmedClips(conversation.id, recordingEnabled = true, mac = me)
        }
        assertEquals(R.string.untranscribed_expired, expired.messageId)
    }

    @Test fun environmentFailurePausesAllWorkWithoutChargingTheCurrentClip() {
        val failures = listOf(SpeechModelProblem(0), AudioProcessingUnavailable(QnnRequestInterrupted()),
            OutOfMemoryError(), IOException(), TimeoutException())
        for (failure in failures) {
            val store = FakeAudioStore()
            val first = store.add(0, .1f)
            val second = store.add(900_000, .2f)
            var unavailable = true
            val attempts = mutableListOf<Float>()
            val speech = SyntheticSpeech(decode = {
                attempts += it
                if (unavailable) throw failure
                "recovered transcription"
            })
            val conversations = confirm(store, speech)
            val releasesBefore = speech.releases
            val statuses = mutableListOf<Pair<String, ManualTranscriptionStatus?>>()
            val retry = mutableListOf<Boolean>()
            val processor = AudioProcessor(store, Any(), speech, onClipFailure = retry::add)

            assertSame(failure, assertThrows(failure.javaClass) {
                processor.drain({ true }, onManualStatus = { id, status -> statuses += id to status }) {
                    error("An unavailable model cannot publish")
                }
            })
            assertEquals(listOf(.1f), attempts)
            assertEquals(releasesBefore + 1, speech.releases)
            assertTrue(retry.isEmpty())
            assertEquals(listOf(first, second), store.clips().filterNot { it.has(AUDIO_FAILURES) }.map { it.audioClipId() })
            assertEquals(listOf(conversations.getValue(first) to ManualTranscriptionStatus.RUNNING,
                conversations.getValue(first) to ManualTranscriptionStatus.QUEUED), statuses)
            assertEquals(conversations.values.associateWith { ManualTranscriptionStatus.QUEUED },
                AudioLedger(store).pendingTranscriptionStatuses())

            unavailable = false
            val published = mutableListOf<String>()
            processor.drain({ true }) { published += it.clipId; "rec:${it.clipId}" }
            assertEquals(listOf(first, second), published)
        }
    }

    @Test fun eachManualConversationReportsItsOwnResultInTheSameDrain() {
        val store = FakeAudioStore()
        val bad = store.add(0, .1f)
        val first = store.add(900_000, .2f)
        val second = store.add(1_800_000, .3f)
        val speech = SyntheticSpeech(decode = {
            check(it != .1f) { "ASR rejects this particular clip" }
            "transcript"
        })
        val conversations = confirm(store, speech)
        val statuses = mutableListOf<Pair<String, ManualTranscriptionStatus?>>()
        val published = mutableListOf<String>()

        AudioProcessor(store, Any(), speech).drain({ true }, onManualStatus = { id, status -> statuses += id to status }) {
            published += it.clipId
            "rec:${it.clipId}"
        }

        assertEquals(listOf(first, second), published)
        assertEquals(listOf(
            conversations.getValue(bad) to ManualTranscriptionStatus.RUNNING,
            conversations.getValue(bad) to ManualTranscriptionStatus.FAILED,
            conversations.getValue(first) to ManualTranscriptionStatus.RUNNING,
            conversations.getValue(first) to null,
            conversations.getValue(second) to ManualTranscriptionStatus.RUNNING,
            conversations.getValue(second) to null,
        ), statuses)
    }

    @Test fun finishingOneConfirmedClipDoesNotHideAnotherFailureInTheSameConversation() {
        val store = FakeAudioStore()
        val bad = store.add(0, .1f)
        val good = store.add(40_000, .2f)
        val speech = SyntheticSpeech(decode = {
            check(it != .1f) { "ASR rejects this particular clip" }
            "transcript"
        })
        val conversation = confirm(store, speech).getValue(bad)
        val statuses = mutableMapOf<String, ManualTranscriptionStatus?>()
        val published = mutableListOf<String>()

        AudioProcessor(store, Any(), speech).drain({ true }, onManualStatus = { id, status -> statuses[id] = status }) {
            published += it.clipId
            "rec:${it.clipId}"
        }

        assertEquals(listOf(good), published)
        assertEquals(mapOf(conversation to ManualTranscriptionStatus.FAILED), statuses)
        assertTrue(AudioLedger(store).listConversations().single().transcribePending)
    }

    @Test fun failureCountAndLastAttemptSurviveReloadAndStillStopAtThree() {
        val store = FakeAudioStore()
        val id = store.add(0, .1f)
        var calls = 0
        val speech = SyntheticSpeech(analyze = {
            calls++
            throw CorruptAudioFile()
        })
        fun process() = AudioProcessor(store, Any(), speech).drain({ true }) { error("Failed audio cannot publish") }
        repeat(2) { process() }
        val lastAttempt = store.clipAt(id).getLong(AUDIO_LAST_ATTEMPT)
        assertTrue(lastAttempt > 0L)

        store.reload()
        assertEquals(2, store.clipAt(id).getInt(AUDIO_FAILURES))
        assertEquals(lastAttempt, store.clipAt(id).getLong(AUDIO_LAST_ATTEMPT))
        process()
        store.reload()
        process()
        assertEquals(3, calls)
        assertEquals(3, store.clipAt(id).getInt(AUDIO_FAILURES))
        assertEquals(ManualTranscriptionStatus.FAILED, AudioLedger(store).pendingTranscriptionStatuses()[id])
    }
}
