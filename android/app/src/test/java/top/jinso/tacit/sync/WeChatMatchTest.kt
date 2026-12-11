package top.jinso.tacit.sync

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.wechat.WeChatMessage
import java.time.ZonedDateTime

class WeChatMatchTest {
    private val time = ZonedDateTime.parse("2026-02-03T01:02:00Z")
    private val message = WeChatMessage("甲", time, "样品已签收", time.toLocalDateTime())
    private val pairing = SyncDestination("fixture-hub", "fixture-phone")

    @Test fun onlyViewAndAdminSendAMatchRequest() = runBlocking {
        val sent = mutableListOf<String?>()
        for (role in listOf("collect", null, "agent", "view", "admin")) {
            val data = connection(role)
            val match = matchForwardedWeChat(Mutex(), { data }, listOf(message), pairing) { _, _ ->
                sent += role
                JSONObject().put("chat", "甲的备注")
            }
            if (role == "view" || role == "admin") assertEquals("甲的备注", match?.chat)
            else assertNull(role, match)
        }
        assertEquals(listOf("view", "admin"), sent)
    }

    @Test fun sendsOnlyTheLatest200TextMessages() = runBlocking {
        val text = (0L..200L).map { minute -> message.copy(time = time.plusMinutes(minute)) }
        val image = message.copy(time = time.plusMinutes(201), body = "[图片] 样图.jpg")
        val input = listOf(text.last(), image) + text.dropLast(1).reversed()
        var request: JSONObject? = null
        matchForwardedWeChat(Mutex(), { connection() }, input, pairing) { _, body ->
            request = body
            JSONObject()
        }
        val sent = checkNotNull(request).getJSONArray("messages")
        assertEquals(200, sent.length())
        val sentTimes = List(sent.length()) { sent.getJSONObject(it).getLong("t") }
        assertEquals(text.drop(1).map { it.time.toInstant().toEpochMilli() }, sentTimes)
    }

    @Test fun truncatesUtf16FieldsWithoutSplittingPairsAndKeepsTheOriginalSpeakerName() = runBlocking {
        val senderPrefix = "甲".repeat(511)
        val bodyPrefix = "样".repeat(19_999)
        val long = message.copy(sender = senderPrefix + "😀乙", body = bodyPrefix + "😀品")
        val exact = message.copy(sender = "乙".repeat(510) + "😀", body = "品".repeat(19_998) + "😀")
        var request: JSONObject? = null
        val match = matchForwardedWeChat(Mutex(), { connection() }, listOf(long, exact), pairing) { _, body ->
            request = body
            JSONObject().put("speakers", JSONObject().put(senderPrefix, "me").put(exact.sender, "other"))
        }
        val sent = checkNotNull(request).getJSONArray("messages")
        assertEquals(senderPrefix, sent.getJSONObject(0).getString("sender"))
        assertEquals(bodyPrefix, sent.getJSONObject(0).getString("body"))
        assertEquals(exact.sender, sent.getJSONObject(1).getString("sender"))
        assertEquals(exact.body, sent.getJSONObject(1).getString("body"))
        assertEquals(mapOf(long.sender to true, exact.sender to false), match?.speakers)
    }

    @Test fun aSharedTruncatedNameDoesNotIdentifyAnOwner() = runBlocking {
        val prefix = "甲".repeat(512)
        val first = message.copy(sender = prefix + "乙")
        val second = message.copy(sender = prefix + "丙")
        val match = matchForwardedWeChat(Mutex(), { connection() }, listOf(first, second), pairing) { _, _ ->
            JSONObject().put("chat", "样品").put("speakers", JSONObject().put(prefix, "me"))
        }
        assertEquals("样品", match?.chat)
        assertEquals(emptyMap<String, Boolean>(), match?.speakers)
    }

    @Test fun aPairingChangeWhileQueuedPreventsTheRequest() = runBlocking {
        val reads = Mutex(locked = true)
        val original = connection()
        var current = original
        val sent = mutableListOf<String>()
        val lookup = async(start = CoroutineStart.UNDISPATCHED) {
            matchForwardedWeChat(reads, { current }, listOf(message), pairing) { data, _ ->
                sent += data.getString("hub")
                JSONObject().put("chat", "甲的备注")
            }
        }
        current = connection().put("hub", "another-fixture-hub")
        reads.unlock()
        assertNull(lookup.await())
        assertEquals(emptyList<String>(), sent)

        current = original
        val match = matchForwardedWeChat(reads, { current }, listOf(message), pairing) { data, _ ->
            sent += data.getString("hub")
            JSONObject().put("chat", "甲的备注")
        }
        assertEquals("甲的备注", match?.chat)
        assertEquals(listOf("fixture-hub"), sent)
    }

    private fun connection(role: String? = "view") =
        JSONObject().put("hub", "fixture-hub").put("device", "fixture-phone").put("role", role)
}
