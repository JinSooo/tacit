package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class UnusedVoicesTest {
    private fun vector(vararg head: Float) = FloatArray(512) { head.getOrElse(it) { 0f } }
    private fun voice(id: String, seconds: Double, vararg head: Float) = JSONObject()
        .put("id", id).put("seconds", seconds).put("segments", 1).put("order", 0).put("conversations", JSONArray())
        .putVector("vector", vector(*head))
    private fun clip(conversation: String, start: Long, vararg speakers: String) = JSONObject()
        .put("id", "$conversation-$start").put("start", start).put("samples", 30 * SAMPLE_RATE).put("analyzed", true)
        .put("conversation", conversation)
        .put("utterances", JSONArray(speakers.map { JSONObject().put("speaker", it).put("start", 0).put("length", SAMPLE_RATE) }))

    private val hour = 3_600_000L
    private val now = 100 * hour
    private val mac = MacVoiceprint(vector(1f, 0f), threshold = 0.49)
    private fun ids(list: List<JSONObject>) = list.map { it.getString("id") }.toSet()

    @Test fun onceMeIsKnownOnlyMeStaysAfterAConversationEnds() {
        val speakers = listOf(
            voice("me-long", 60.0, 1f, 0f),
            voice("me-short", 2.0, 0.95f, 0.2f),  // too short to count as "me" yet, but it can grow into it
            voice("other", 120.0, 0f, 1f),
            voice("not-me", 30.0, 0.9f, 0.1f).put("notMe", true),
            voice("ignored", 30.0, 0f, 1f).put("ignored", true),
            voice("named", 30.0, 0f, 1f).put("name", "某人"),
            voice("live-other", 10.0, 0f, 1f),
        )
        val clips = listOf(
            clip("ended", now - 2 * hour, "me-long", "other", "ignored", "named"),
            clip("live", now - 60_000, "me-long", "live-other"),
        )
        // Other people's voices go once their conversation is over; one still going keeps its numbering voices.
        assertEquals(setOf("other", "ignored", "named"), ids(unusedVoices(speakers, clips, mac, now)))
    }

    @Test fun aPhoneMarkedMeWithoutTheComputerKeepsOnlyThatVoice() {
        val speakers = listOf(voice("mine", 60.0, 1f, 0f).put("me", true), voice("close", 30.0, 0.95f, 0.2f))
        val clips = listOf(clip("ended", now - 2 * hour, "mine", "close"))
        assertEquals(setOf("close"), ids(unusedVoices(speakers, clips, null, now)))
    }

    @Test fun beforeMeIsKnownVoicesStayWhileTheirAudioDoes() {
        val speakers = listOf(voice("heard", 60.0, 0f, 1f), voice("gone", 60.0, 0f, 1f), voice("skipped", 5.0, 0f, 1f).put("ignored", true))
        val clips = listOf(clip("ended", now - 2 * hour, "heard"))
        assertEquals(setOf("gone"), ids(unusedVoices(speakers, clips, null, now)))
    }

    @Test fun anUnattachedClipKeepsItsVoices() {
        val speakers = listOf(voice("waiting", 10.0, 0f, 1f))
        val clips = listOf(clip("", now - 5 * hour, "waiting"))
        assertEquals(emptySet<String>(), ids(unusedVoices(speakers, clips, mac, now)))
    }
}
