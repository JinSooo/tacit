package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AdoptMacVoiceTest {
    private fun vector(vararg head: Float) = FloatArray(512) { head.getOrElse(it) { 0f } }
    private fun store(vararg voices: JSONObject) = UntranscribedConversationTest.FakeAudioStore().also { store ->
        voices.forEach { store.index.getJSONArray("speakers").put(it) }
    }
    private fun voice(id: String, seconds: Double, vararg head: Float, me: Boolean = false) = JSONObject()
        .put("id", id).put("seconds", seconds).put("segments", 2).put("order", 0).put("me", me)
        .put("conversations", JSONArray()).putVector("vector", vector(*head))

    private val mac = MacVoiceprint(vector(1f, 0f), threshold = 0.49)

    @Test fun keepsThePhonesOwnMatchedVoicesAsMe() {
        val store = store(voice("near", 60.0, 0.9f, 0.3f), voice("closer", 30.0, 1f, 0.1f), voice("other", 120.0, 0f, 1f))
        val ledger = AudioLedger(store)

        val me = ledger.adoptMacVoice(mac)!!
        assertTrue(me.getBoolean("me"))
        assertEquals(90.0, me.getDouble("seconds"), 1e-9)
        // Weighted by speech time, from the phone's own voices; the unrelated voice does not count.
        val expected = AudioPolicy.unit(vector(
            (AudioPolicy.unit(vector(0.9f, 0.3f))[0] * 60 + AudioPolicy.unit(vector(1f, 0.1f))[0] * 30).toFloat(),
            (AudioPolicy.unit(vector(0.9f, 0.3f))[1] * 60 + AudioPolicy.unit(vector(1f, 0.1f))[1] * 30).toFloat(),
        ))
        val kept = me.vectorOrNull("vector")!!
        assertEquals(expected[0], kept[0], 1e-5f)
        assertEquals(expected[1], kept[1], 1e-5f)
        // Without the computer, the phone still knows who "me" is.
        assertNotNull(ledger.meVoice(null))
        assertTrue(isMeSpeaker(store.speakers().single { it.getString("id") == me.getString("id") }, null))
    }

    @Test fun fallsBackToTheComputerPrintWhenNoPhoneVoiceMatched() {
        val store = store(voice("other", 120.0, 0f, 1f))
        val me = AudioLedger(store).adoptMacVoice(mac)!!
        assertEquals(1f, me.vectorOrNull("vector")!![0], 1e-6f)
        assertEquals(0.0, me.getDouble("seconds"), 1e-9)
    }

    @Test fun leavesAPhoneThatAlreadyKnowsMeAlone() {
        val store = store(voice("mine", 30.0, 1f, 0f, me = true), voice("near", 60.0, 0.9f, 0.3f))
        assertNull(AudioLedger(store).adoptMacVoice(mac))
        assertEquals(2, store.speakers().size)
        assertNull(AudioLedger(store(voice("near", 60.0, 0.9f, 0.3f))).adoptMacVoice(null))
    }
}
