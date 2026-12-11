package top.jinso.tacit.sync

import org.json.JSONObject
import top.jinso.tacit.audio.RelistenBatch

internal suspend fun pushConversationRelisten(
    enabled: Boolean, supported: Boolean, pending: () -> List<Pair<RelistenBatch, String>>,
    send: suspend (String, JSONObject) -> JSONObject, finish: (RelistenBatch) -> Unit,
) {
    if (!enabled || !supported) return
    for ((batch, body) in pending()) {
        val reply = try {
            send("conversation.relisten.set", batch.upload(body))
        } catch (error: DeviceStatus) {
            if (error.status == 409) continue // Hub temporarily read-only.
            if (error.status in setOf(400, 403, 404, 413)) {
                finish(batch)
                continue
            }
            throw error
        }
        // A deleted root or changed revision cannot accept this immutable batch.
        require(reply.opt("duplicate") is Boolean || reply.has("current_revision_id"))
        finish(batch)
    }
}
