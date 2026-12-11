package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.wechat.WeChatChatMatch
import top.jinso.tacit.wechat.WeChatMessage
import top.jinso.tacit.wechat.skipWeChatMedia
import java.util.concurrent.TimeUnit

private const val WECHAT_MATCH_BUDGET = 5_000L
private const val MAX_MATCH_MESSAGES = 200
private const val MAX_MATCH_SENDER = 512
private const val MAX_MATCH_BODY = 20_000

internal suspend fun matchForwardedWeChat(
    reads: Mutex,
    connection: () -> JSONObject?,
    messages: List<WeChatMessage>,
    destination: SyncDestination,
    budgetMillis: Long = WECHAT_MATCH_BUDGET,
    send: suspend (JSONObject, JSONObject, () -> Int) -> JSONObject,
): WeChatChatMatch? {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMillis)
    val remainingMillis = { TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()).coerceAtLeast(0).toInt() }
    return try {
        withTimeoutOrNull(budgetMillis) {
            reads.withLock {
                val data = connection() ?: return@withLock null
                if (data.liveDestination() != destination) return@withLock null
                val role = data.optionalString("role")
                if (role != "view" && role != "admin") return@withLock null
                val latest = messages.filterNot { skipWeChatMedia(it.body) }
                    .sortedBy { it.time.toInstant() }.takeLast(MAX_MATCH_MESSAGES)
                if (latest.isEmpty()) return@withLock null
                val originalNames = mutableMapOf<String, MutableSet<String>>()
                val batch = JSONArray()
                for (message in latest) {
                    val sender = message.sender.truncateUtf16(MAX_MATCH_SENDER)
                    originalNames.getOrPut(sender) { mutableSetOf() }.add(message.sender)
                    batch.put(JSONObject().put("sender", sender).put("t", message.time.toInstant().toEpochMilli())
                        .put("body", message.body.truncateUtf16(MAX_MATCH_BODY)))
                }
                val match = WeChatChatMatch.decode(send(data, JSONObject().put("messages", batch), remainingMillis))
                // The form uses full export names. A truncated name shared by two speakers identifies neither.
                match.copy(speakers = buildMap {
                    for ((sender, fromMe) in match.speakers) {
                        val original = originalNames[sender]?.singleOrNull() ?: continue
                        put(original, fromMe)
                    }
                })
            }
        }
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        null
    }
}

private fun String.truncateUtf16(max: Int): String {
    if (length <= max) return this
    val end = if (Character.isSurrogatePair(this[max - 1], this[max])) max - 1 else max
    return substring(0, end)
}
