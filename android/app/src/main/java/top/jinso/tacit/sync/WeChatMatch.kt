package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.wechat.WeChatChatMatch
import top.jinso.tacit.wechat.WeChatMessage

private const val WECHAT_MATCH_BUDGET = 5_000L

internal suspend fun matchForwardedWeChat(
    reads: Mutex,
    connection: () -> JSONObject?,
    messages: List<WeChatMessage>,
    send: suspend (JSONObject, JSONObject) -> JSONObject,
): WeChatChatMatch? {
    val request = JSONObject().put("messages", JSONArray(messages.map {
        JSONObject().put("sender", it.sender).put("t", it.time.toInstant().toEpochMilli()).put("body", it.body)
    }))
    val reply = try {
        withTimeoutOrNull(WECHAT_MATCH_BUDGET) {
            reads.withLock {
                val data = connection()
                if (data?.liveDestination() == null) return@withLock null
                val role = data.optionalString("role")
                if (role != "view" && role != "admin") return@withLock null
                send(data, request)
            }
        }
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        null
    }
    return reply?.let(WeChatChatMatch::decode)
}
