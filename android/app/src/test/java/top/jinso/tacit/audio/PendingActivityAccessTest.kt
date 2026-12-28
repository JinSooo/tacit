package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.UntranscribedConversationTest.FakeAudioStore

class PendingActivityAccessTest {
    private val disk = FakeAudioStore()
    private val deletion = AudioRecordDeletion("withdrawn", "cut-old")
    private val pending = PendingActivityAudio(listOf(deletion))
    private fun fresh(start: Long, stamp: String = pending.stamp): String {
        val id = disk.addClip(start, FloatArray(SAMPLE_RATE) { .6f })
        disk.saveClip(disk.clip(id)!!.put(CAPTURE_DURING_ERASURE, stamp))
        return id
    }
    private fun clip(id: String) = checkNotNull(disk.clip(id))
    private fun saved(id: String, record: String, next: String? = null) {
        val row = JSONObject().put("start", 0).put("length", 100).put("record", record)
        if (next != null) row.put("nextAudio", AudioContinuation(next, 25).json())
        disk.addTranscript(JSONObject().put("clipId", id).put("recordId", record)
            .put("utterances", JSONArray().put(row)).put("conversationId", "same"))
    }

    @Test fun excludeForeignBatchesUnlinkedOwnersAndBothDirectionsOfSharedSpeech() {
        val old = disk.addClip(4000, FloatArray(SAMPLE_RATE) { .3f })
        val other = AudioRecordDeletion("elsewhere", "ref")
        val previous = fresh(2000, PendingActivityAudio(listOf(other)).stamp)
        val shared = fresh(8000)
        val tail = fresh(9000)
        val chain = fresh(10000)
        val reverse = fresh(11000)
        val ref = fresh(12000)
        val row = fresh(13000)
        val split = fresh(14000)
        val live = fresh(15000)
        val safe = fresh(1) // The clock moved backwards. Only capture provenance counts.
        saved(old, "old", tail)
        saved(row, "withdrawn")
        saved(safe, "fresh")
        clip(chain).put("previousAudio", AudioContinuation(tail, 10).json())
        clip(reverse).put("previousAudio", AudioContinuation("missing", 90).json())
        clip(split).put("segmentSplit", true)
        clip(live).getJSONArray("utterances").put(JSONObject().put("record", "withdrawn"))
        val opened = mutableListOf<String>()
        val watched = object : AudioStore by disk {
            override fun exists(id: String) = disk.exists(id).also { opened += id }
            override fun pcm(id: String) = disk.pcm(id).also { opened += id }
        }
        val view = pending.available(watched, mapOf("withdrawn" to shared)) { if (it == ref) "cut-old" else it }
        for (id in listOf(old, previous, shared, tail, chain, reverse, ref, row, split, live)) {
            assertTrue(disk.exists(id))
            assertFalse(view.exists(id))
            assertNull(view.clip(id))
            assertThrows(IllegalStateException::class.java) { view.pcm(id) }
        }
        assertTrue(opened.isEmpty())
        assertTrue(view.exists(safe))
        assertArrayEquals(disk.pcm(safe), view.pcm(safe), 0f)
        assertEquals(listOf(safe, safe), opened)
        assertEquals(listOf(safe), view.clipsBetween(0, 20000).map { it.audioClipId() })
        assertNull(view.transcript("withdrawn"))
        assertEquals(listOf("fresh"), view.transcriptsOf("same").map { it.getString("recordId") })
        assertEquals(3, disk.transcripts().size)
        assertEquals(PendingActivityAudio(listOf(other, deletion)).stamp, PendingActivityAudio(listOf(deletion, other)).stamp)
        assertNotEquals(pending.stamp, PendingActivityAudio(listOf(other, deletion)).stamp)
    }

    @Test fun aHiddenClipCannotContributeSpeechToAConsentThresholdOrBeRebuiltByTheLedger() {
        disk.addSpeaker(JSONObject().put("id", "me").put("me", true).putVector("vector", floatArrayOf(1f, 0f)))
        disk.addSpeaker(JSONObject().put("id", "other").put("notMe", true))
        fun speech(who: String, seconds: Int, visible: Boolean): String {
            val samples = SAMPLE_RATE * seconds
            val id = disk.addClip(disk.clips().size * 30_000L, FloatArray(samples) { if (visible) .4f else .9f })
            val clip = clip(id).put("conversation", "room").put("analyzed", true)
            val row = JSONObject().put("start", 0).put("length", samples).put("speaker", who)
            if (visible) clip.put(CAPTURE_DURING_ERASURE, pending.stamp)
            else row.put("record", "withdrawn").put("text", "旧句").put("done", true)
            clip.put("utterances", JSONArray().put(row))
            disk.saveClip(clip)
            return id
        }
        disk.addConversation(JSONObject().put("id", "room").put("labels", JSONObject().put("me", 1).put("other", 2)))
        val old = speech("me", 5, false)
        val another = speech("other", 2, true)
        val mine = speech("me", 19, true)
        val published = mutableListOf<String>()
        val engine = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = error("Already analyzed")
            override fun transcribe(samples: FloatArray): String {
                check(samples.all { it == .4f })
                return "图书馆"
            }
        }
        fun drain(): AudioStore {
            val visible = pending.available(disk, mapOf("withdrawn" to null)) { it }
            AudioProcessor(visible, Any(), engine).drain({ true }) { published += it.clipId; "id-" + it.clipId }
            return visible
        }
        val first = drain()
        assertTrue(published.isEmpty())
        assertEquals(setOf(another, mine), first.clipsOf("room").mapTo(hashSetOf()) { it.audioClipId() })
        assertNull(disk.transcript("withdrawn"))
        val final = speech("me", 1, true)
        val ready = drain()
        assertEquals(listOf(another, mine, final), published)
        val ledger = AudioLedger(ready)
        val detail = ledger.renderDetails(mapOf("id-$another" to "对方：图书馆"), hasPlayableRecord = { id, _ -> id == another })
        val target = detail.getValue("id-$another").audio.getValue(0).audio
        assertEquals(another, target.clipId)
        assertNotNull(ledger.retainedUtterance(target, 0) { _, _ -> true })
        assertNull(ledger.retainedUtterance(target.copy(clipId = old), 0) { _, _ -> true })
        assertNull(ledger.retainedUtterance(target, 0) { _, _ -> false })
        assertNull(disk.transcript("withdrawn"))
        assertTrue(disk.exists(old))
    }
}
