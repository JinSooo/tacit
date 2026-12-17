package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

/** What the user said shows on this phone before the conversation reaches the 20 s that let it be transcribed. */
class OwnWordsTest {
    private val store = UntranscribedConversationTest.FakeAudioStore()
    private val ledger = AudioLedger(store)
    private val at = System.currentTimeMillis() - 3_600_000L
    private val heard = mutableListOf<Float>()
    private val published = mutableListOf<AudioPublication>()
    private var onDevice: (Float) -> String = { if (it == MINE) "我一会儿去取快递" else "别人说的话" }

    /** One voice per sample value. The normal engine may upload, so a draft must never reach it. */
    private inner class Speech(private val mayPublish: Boolean) : SpeechEngine {
        override fun segments(pcm: FloatArray): List<VoiceSegment> {
            val spans = mutableListOf<VoiceSegment>()
            var from = 0
            while (from < pcm.size) {
                var until = from
                while (until < pcm.size && pcm[until] == pcm[from]) until++
                if (pcm[from] != 0f) spans += VoiceSegment(from, pcm.copyOfRange(from, until),
                    if (pcm[from] == MINE) floatArrayOf(1f, 0f) else floatArrayOf(0f, 1f))
                from = until
            }
            return spans
        }
        override fun transcribe(samples: FloatArray): String {
            assertTrue("audio below the gate reached an engine that may upload it", mayPublish)
            return if (samples[0] == MINE) "整场里我说的话" else "整场里对方说的话"
        }
        override fun recognizeOnDevice(samples: FloatArray): SpeechRecognition {
            heard += samples[0]
            return SpeechRecognition(onDevice(samples[0]))
        }
    }

    private fun speech(vararg parts: Pair<Float, Int>) = FloatArray(parts.sumOf { it.second } * SAMPLE_RATE).also { pcm ->
        var from = 0
        for ((value, seconds) in parts) {
            pcm.fill(value, from, from + seconds * SAMPLE_RATE)
            from += seconds * SAMPLE_RATE
        }
    }

    private fun drain(mayPublish: Boolean = false, allowed: () -> Boolean = { true }) =
        AudioProcessor(store, Any(), Speech(mayPublish)).drain(allowed) {
            published += it
            "rec:${it.clipId}"
        }

    private fun capture(start: Long, pcm: FloatArray): String {
        val id = store.addClip(start, pcm)
        store.saveClip(store.clips().single { it.audioClipId() == id }.apply { startAudioTiming(AudioStage.QUEUE, start) })
        return id
    }

    /** A voice the phone already knows as the user, as after the one-time confirmation. */
    private fun knowMe() {
        val me = JSONObject().put("id", "me").putVector("vector", floatArrayOf(1f, 0f)).put("me", true)
            .put("seconds", 60).put("segments", 5).put("conversations", JSONArray())
        store.addSpeaker(me)
        store.saveSpeakers(listOf(me))
    }

    private fun words() = ledger.listConversations().single().untranscribedInfo!!.ownWords

    @Test fun onlyTheUsersOwnSentencesAreRecognizedAndNothingIsPublished() {
        knowMe()
        capture(at, speech(0f to 2, OTHER to 5, 0f to 1, MINE to 3))
        drain()

        assertEquals(listOf(MINE), heard)
        assertEquals(listOf(OwnWords(at + 8_000, at + 11_000, "我一会儿去取快递")), words())
        assertTrue(published.isEmpty() && store.transcripts().isEmpty())
        val info = ledger.listConversations().single().untranscribedInfo!!
        assertEquals(UntranscribedInfo.State.WAITING, info.state)
        assertEquals(3_000L, info.mySpeechMillis)
        assertEquals(AudioStage.PRESENCE, store.clips().single().audioStage())

        store.reload()
        drain()
        assertEquals("a saved draft is not recognized again", 1, heard.size)
        assertEquals(1, words().size)
    }

    @Test fun nobodyIsRecognizedBeforeTheUsersVoiceIsKnown() {
        capture(at, speech(MINE to 3, OTHER to 5))
        drain()
        assertTrue(heard.isEmpty() && words().isEmpty())
    }

    @Test fun reachingTwentySecondsPublishesTheWholeConversationAndDropsTheDraft() {
        knowMe()
        val short = capture(at, speech(MINE to 3, OTHER to 5))
        drain()
        assertEquals(1, words().size)
        val rest = capture(at + 60_000, speech(MINE to 18))
        drain(mayPublish = true)

        assertEquals(listOf(short, rest), published.map { it.clipId })
        assertTrue(published.first().body.let { "整场里我说的话" in it && "整场里对方说的话" in it })
        store.reload()
        assertFalse(store.clips().joinToString().contains("取快递"))
        assertFalse(store.transcripts().joinToString().contains("取快递"))
        assertFalse(ledger.listConversations().single().hasUntranscribedClips)
    }

    @Test fun sayingThisIsNotMeHidesTheWordsAtOnceAndThenErasesThem() {
        knowMe()
        capture(at, speech(MINE to 3))
        drain()
        ledger.unmarkMe("me")
        assertTrue(words().isEmpty())
        drain()
        store.reload()
        assertFalse(store.clips().single().toString().contains("取快递"))
    }

    @Test fun secretsAreRemovedBeforeAnythingIsSaved() {
        knowMe()
        val key = "sk-ant-api03-" + "a1B2c3D4".repeat(8)
        onDevice = { "密钥是 $key" }
        capture(at, speech(MINE to 3))
        drain()
        store.reload()
        assertFalse(store.clips().single().toString().contains(key))
        assertFalse(words().single().text.contains(key))
    }

    @Test fun aFailedDraftNeitherCountsAsAFailureNorBlocksOtherConversations() {
        knowMe()
        capture(at, speech(MINE to 3))
        val long = capture(at + 3_000_000, speech(MINE to 25))
        onDevice = { error("synthetic recognizer failure") }
        drain(mayPublish = true)

        assertEquals(listOf(long), published.map { it.clipId })
        val waiting = store.clips().first()
        assertEquals(AudioStage.PRESENCE, waiting.audioStage())
        assertTrue(waiting.canAttemptAudio() && waiting.optInt(AUDIO_FAILURES) == 0)
        drain(mayPublish = true)
        assertEquals("one bad sentence is not tried again with every new recording", 1, heard.size)
    }

    @Test fun anInterruptedRecognizerIsTriedAgainLater() {
        knowMe()
        capture(at, speech(MINE to 3))
        onDevice = { throw AudioProcessingUnavailable(IOException("synthetic restart")) }
        drain()
        assertTrue(words().isEmpty())
        onDevice = { "我一会儿去取快递" }
        drain()
        assertEquals("我一会儿去取快递", words().single().text)
    }

    @Test fun aStoppedDrainSavesNothing() {
        knowMe()
        capture(at, speech(MINE to 3))
        var stopped = false
        onDevice = { stopped = true; "我一会儿去取快递" }
        drain { !stopped }
        store.reload()
        assertTrue(words().isEmpty())
    }

    private companion object {
        const val MINE = .8f
        const val OTHER = .2f
    }
}
