package top.jinso.tacit.audio

import java.time.ZoneOffset
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.readableTranscriptTurns

class TranscriptAudioTest {
    private val store = UntranscribedConversationTest.FakeAudioStore()
    private val ledger = AudioLedger(store)
    private val now = 1_800_000_000_000L

    init {
        store.addConversation(JSONObject().put("id", "fictional")
            .put("labels", JSONObject().put("alice", 1).put("bob", 2)))
    }

    private fun utterance(from: Int, count: Int, voice: String, text: String) =
        JSONObject().put("start", from).put("length", count).put("speaker", voice).put("text", text)

    private fun publish(record: String, vararg rows: JSONObject): Pair<String, String> {
        val clipId = store.addClip(now, FloatArray(SAMPLE_RATE * 2))
        val clip = store.clips().last().put("conversation", "fictional").put("analyzed", true)
            .put("utterances", JSONArray(rows.toList()))
        val published = checkNotNull(audioPublication(clip, rows.toList(), ZoneOffset.UTC) { "对方 1" })
        ledger.persistTranscript(clip, record)
        rows.forEach { it.put("record", record).put("done", true).remove("text") }
        store.save(clip)
        return clipId to published.body
    }

    @Test fun oneSecondTwoClipsAndMergedLinesStillResolveDistinctSampleRanges() {
        val (first, firstBody) = publish("first",
            utterance(300, 1200, "alice", "Blue notebook"),
            utterance(1500, 20, "alice", "。"),
            utterance(2000, 1300, "alice", "Red envelope"),
            utterance(4500, 900, "bob", "Yellow postcard"),
        )
        val (second, secondBody) = publish("second", utterance(300, 1200, "alice", "Green notebook"))
        val details = ledger.renderDetails(mapOf("first" to firstBody, "second" to secondBody),
            now = now, hasPlayableRecord = { clip, record -> clip == if (record == "first") first else second })
        val part = details.getValue("first")
        assertEquals(listOf(0, 1), readableTranscriptTurns(part.body).first().sourceLines)
        assertEquals(
            listOf(TranscriptAudio("first", first, 0, 300, 1500), TranscriptAudio("first", first, 2, 2000, 3300),
                TranscriptAudio("first", first, 3, 4500, 5400)),
            part.audio.values.map { it.audio },
        )
        assertEquals(TranscriptAudio("second", second, 0, 300, 1500), details.getValue("second").audio.getValue(0).audio)
        assertEquals(3, part.audio.values.map { it.audio.key }.toSet().size)
    }

    @Test fun revisionsRedactionsOverlapExpiryAndMissingPcmKeepTheTextOnly() {
        val (id, body) = publish("first",
            utterance(0, 3000, "alice", "Public line overlapping secret"),
            utterance(2500, 2000, "bob", "This entry was [已脱敏]"),
            utterance(5000, 2000, "alice", "Safe standalone line"),
        )
        fun details(time: Long, canPlay: Boolean = true, original: String = body) =
            ledger.renderDetails(mapOf("first" to original), retentionDays = 1, now = time,
                hasPlayableRecord = { clip, record -> canPlay && id == clip && record == "first" }).getValue("first")

        val retained = details(now)
        assertEquals(setOf(2), retained.audio.keys)
        assertEquals(now + 86_400_001, retained.audio.getValue(2).expiresAt)
        assertTrue(details(now, canPlay = false).audio.isEmpty())
        val revised = body.replace("Safe standalone line", "Reworded edition")
        assertEquals(TranscriptDetail(revised), details(now, original = revised))
        assertTrue(details(now + 86_400_000).audio.isNotEmpty())
        assertEquals(retained.body, details(now + 86_400_001).body)
        assertTrue(details(now + 86_400_001).audio.isEmpty())
        store.dropPcm(id)
        assertEquals(retained.body, details(now).body)
        assertTrue(details(now).audio.isEmpty())
    }

    @Test fun translatedAndLegacyRedactionsDoNotOfferReplay() {
        val (_, body) = publish("masked",
            utterance(0, 2000, "alice", "只剩这一段 [REDACTED:phrase]"),
            utterance(4000, 2000, "alice", "还有 [已脱敏]"),
            utterance(8000, 2000, "alice", "这句可以听。"))
        val detail = ledger.renderDetails(mapOf("masked" to body), retentionDays = 7, now = now,
            hasPlayableRecord = { _, _ -> true }).getValue("masked")
        assertEquals(setOf(2), detail.audio.keys)
    }

    @Test fun speakerNamesCannotMovePlaybackToTheNextTextLine() {
        val (clip, body) = publish("original",
            utterance(200, 100, "alice", "Blue notebook"),
            utterance(400, 100, "bob", "Red envelope"),
        )
        store.addSpeaker(JSONObject().put("id", "alice").put("name", "Fictional\nSpeaker：A"))
        val detail = ledger.renderDetails(mapOf("original" to body), now = now,
            hasPlayableRecord = { id, record -> id == clip && record == "original" }).getValue("original")
        assertEquals("Fictional Speaker:A：Blue notebook", detail.body.lines().first())
        assertEquals(2, detail.body.lines().size)
        assertEquals(200, detail.audio.getValue(0).audio.startSample)
        assertEquals(400, detail.audio.getValue(1).audio.startSample)
    }

    @Test fun aPageOrWithdrawnClipCannotReplayItsPendingAudioOrStopAnotherOwner() {
        val playback = SamplePlayback()
        val first = TranscriptAudio("first", "clip-one", 0, 120, 450)
        val second = TranscriptAudio("second", "clip-two", 0, 120, 450)
        val left = Any()
        val right = Any()
        val previous = checkNotNull(playback.toggle(first.key, left, first))
        val current = checkNotNull(playback.toggle(second.key, right, second))
        playback.stopOwned(left)
        playback.stopSample()
        playback.stopTranscript { it.recordId == first.recordId }
        assertEquals(second.key, playback.speaker.value)
        assertEquals(second.clipId, playback.playingClip())
        assertNull(playback.playingClip(includeTranscript = false))
        playback.stopTranscript { it.clipId == second.clipId }
        for (request in listOf(previous, current)) {
            var released = false
            playback.play(request, start = { fail("Invalidated original audio started") }, close = { released = true })
            assertTrue(released)
        }
        assertNull(playback.speaker.value)
    }
}
