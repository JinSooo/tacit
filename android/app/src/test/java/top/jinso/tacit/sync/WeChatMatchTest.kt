package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import top.jinso.tacit.wechat.WeChatMessage
import java.time.ZonedDateTime

class WeChatMatchTest {
    private val time = ZonedDateTime.parse("2026-02-03T01:02:00Z")
    private val message = WeChatMessage("甲", time, "样品已签收", time.toLocalDateTime())

    @Test fun onlyViewAndAdminSendAMatchRequest() = runBlocking {
        val sent = mutableListOf<String?>()
        for (role in listOf("collect", null, "agent", "view", "admin")) {
            val data = connection(role)
            val match = matchForwardedWeChat(Mutex(), { data }, listOf(message)) { _, _ ->
                sent += role
                JSONObject().put("chat", "甲的备注")
            }
            if (role == "view" || role == "admin") assertEquals("甲的备注", match?.chat)
            else assertNull(role, match)
        }
        assertEquals(listOf("view", "admin"), sent)
    }

    private fun connection(role: String? = "view") =
        JSONObject().put("hub", "fixture-hub").put("device", "fixture-phone").put("role", role)
}
