package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class SpeakerQueryLockTest {
    @Test fun sampleChecksSkipRetiredAndHiddenVoicesButTryLaterClipsWhenAnEarlierFileIsMissing() {
        val backing = UntranscribedConversationTest.FakeAudioStore()
        val ids = listOf("retired", "short", "ignored", "mine", "mine", "mine", "candidate", "retired")
        val clips = ids.mapIndexed { i, speaker ->
            val row = JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", speaker)
            JSONObject().put("id", "clip-$i").put("start", i * 30_000L).put("analyzed", true)
                .put("conversation", "room").put("utterances", JSONArray().put(row))
        }
        for (id in listOf("short", "ignored", "mine", "candidate")) {
            backing.addSpeaker(JSONObject().put("id", id).put("me", id == "mine").put("ignored", id == "ignored")
                .put("seconds", if (id == "candidate") 50 else 1).put("segments", 1)
                .put("conversations", JSONArray(listOf("room"))))
        }
        val probes = mutableListOf<String>()
        val store = object : AudioStore by backing {
            override fun clips() = clips
            override fun exists(id: String): Boolean {
                probes += id
                return id != "clip-3" && id != "clip-6"
            }
        }
        val queries = AudioQueries(store, AudioLedger(store), { 0 })
        assertEquals(listOf("mine" to true, "candidate" to false),
            queries.listSpeakers().map { it.id to it.sampleAvailable })
        assertEquals(listOf("clip-3", "clip-4", "clip-6"), probes)
        probes.clear()
        assertEquals(listOf("ignored" to true, "mine" to true, "candidate" to false),
            queries.listSpeakers(includeIgnored = true).map { it.id to it.sampleAvailable })
        assertEquals(listOf("clip-2", "clip-3", "clip-4", "clip-6"), probes)
    }

    @Test fun speakerSampleFileChecksRunOutsideTheRecordingLock() {
        val lock = Any()
        val backing = UntranscribedConversationTest.FakeAudioStore()
        val count = 2_000
        val ids = (0 until count).map { "fictional-voice-$it" }
        val clips = ids.mapIndexed { i, id ->
            val utterance = JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", id)
            JSONObject().put("id", "fictional-clip-$i").put("conversation", "fixture-conversation")
                .put("start", i * 30_000L).put("analyzed", true).put("utterances", JSONArray(listOf(utterance)))
        }
        ids.forEach {
            backing.addSpeaker(JSONObject().put("id", it).put("me", true)
                .put("seconds", 1).put("segments", 1).put("conversations", JSONArray(listOf("fixture-conversation"))))
        }
        var reads = 0
        var lockedReads = 0
        val store = object : AudioStore by backing {
            override fun clips() = clips
            override fun exists(id: String): Boolean {
                reads++
                if (Thread.holdsLock(lock)) lockedReads++
                return id != "fictional-clip-731"
            }
        }
        val queries = AudioQueries(store, AudioLedger(store), { 0 })
        val voices = queries.listSpeakers(lock = lock)
        assertEquals(ids, voices.map { it.id })
        assertEquals(count - 1, voices.count { it.sampleAvailable })
        assertEquals(count, reads)
        println("Sample file checks: $reads total, $lockedReads under the recording lock")
        assertEquals(0, lockedReads)
    }
}
