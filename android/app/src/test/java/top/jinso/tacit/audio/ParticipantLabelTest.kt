package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class ParticipantLabelTest {
    private fun vector(vararg head: Float) = FloatArray(512) { head.getOrElse(it) { 0f } }
    private fun voice(id: String, seconds: Double, vararg head: Float) = JSONObject()
        .put("id", id).put("seconds", seconds).put("segments", 1).put("order", 0).put("conversations", JSONArray())
        .putVector("vector", vector(*head))

    // 2026-12-06 real phone: one conversation reached "对方 22" because every short first-heard voice got a number.
    @Test fun shortVoicesThatMatchNobodyStayPlainOtherUntilTheyAreLong() {
        val store = UntranscribedConversationTest.FakeAudioStore()
        val first = voice("first", 3.0, 0f, 1f); val second = voice("second", 2.0, 0f, 0f, 1f)
        listOf(first, second).forEach { store.index.getJSONArray("speakers").put(it) }
        store.index.put("conversations", JSONArray().put(JSONObject().put("id", "c").put("labels", JSONObject())))
        val clip = JSONObject().put("conversation", "c")
        val ledger = AudioLedger(store)

        assertEquals(UNNUMBERED, ledger.label(clip, "first"))
        assertEquals(UNNUMBERED, ledger.label(clip, "second"))
        assertEquals("对方", ledger.transcriptLabel(clip, "first"))
        // Heard long enough later: it gets the first number, and the still-short voice keeps none.
        first.put("seconds", 8.0)
        assertEquals(1, ledger.label(clip, "first"))
        assertEquals("对方 1", ledger.transcriptLabel(clip, "first"))
        assertEquals(UNNUMBERED, ledger.label(clip, "second"))
    }
}
