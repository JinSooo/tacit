package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import top.jinso.tacit.audio.voiceprint
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.learnSummaryPointLimit
import top.jinso.tacit.data.summaryUploadPointLimit
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

internal data class AudioSync(
    val retention: Int, val purgeBefore: String?, val deleted: List<String>,
    val policy: JSONObject,
) {
    companion object {
        fun parse(body: JSONObject): AudioSync {
            val days = body.integer("retention_days").also { require(it in 0L..365L) }.toInt()
            val purge = body.optionalString("purge_before")?.also { Instant.parse(it) }
            val deleted = body.getJSONArray("delete_conversations").strings().also { refs ->
                require(refs.all { it.isNotBlank() && it.length <= 512 })
            }
            val voice = body.get("voiceprint")
            if (voice != JSONObject.NULL) {
                require(voice is JSONObject)
                voice.voiceprint()
            }
            return AudioSync(days, purge, deleted, JSONObject().put("retention_days", days).put("voiceprint", voice))
        }
    }

    fun ack(): JSONObject = JSONObject().put("purged_at", purgeBefore).put("deleted", JSONArray(deleted))
}

internal fun summaryUploadBody(connection: JSONObject, summarizing: Boolean, summaries: List<ConversationSummary>): JSONObject {
    val limit = connection.summaryUploadPointLimit()
    return JSONObject().put("summarizing", summarizing).put("summaries", JSONArray(summaries.map { it.uploadJson(limit) }))
}

internal suspend fun syncSummaryOperations(
    connection: JSONObject,
    pullBody: JSONObject,
    send: suspend (String, JSONObject) -> JSONObject,
    relay: Boolean,
    saveLimit: () -> Unit,
    receiveSummaries: (JSONObject) -> Unit,
    uploadSummaries: suspend (suspend (String, JSONObject) -> JSONObject) -> Unit,
) {
    suspend fun sendAndLearn(op: String, body: JSONObject): JSONObject {
        val reply = send(op, body)
        if (connection.learnSummaryPointLimit(reply)) saveLimit()
        return reply
    }

    // Learn what this hub accepts before any upload can be acknowledged with fewer points.
    try {
        receiveSummaries(sendAndLearn("conversations", pullBody))
        uploadSummaries(::sendAndLearn)
    } catch (error: Exception) {
        if (!ignoreSummaryError(error, relay)) throw error
    }
}

private fun ignoreSummaryError(error: Exception, relay: Boolean): Boolean {
    // Older Macs do not have these operations. A mailbox transport failure still ends the round.
    if (error is CancellationException || error is DeviceRemoved) return false
    return !relay || (error is DeviceStatus && error.status in setOf(400, 404))
}

internal suspend fun Vault.pushOwnSummaries(
    destination: SyncDestination, connection: JSONObject = requireNotNull(syncConnection()),
    send: suspend (String, JSONObject) -> JSONObject,
) {
    val summarizing = summaryModel()?.optBoolean("enabled") == true
    val unsent = if (summarizing) unsentSummaries(destination) else emptyList()
    val reply = send("conversations.put", summaryUploadBody(connection, summarizing, unsent))
    val processed = (reply.getJSONArray("saved").strings() + reply.getJSONArray("stale").strings()).toSet()
    reply.optJSONArray("excluded_record_ids")?.let { ids ->
        applyChanges(destination, ids.strings().map(::summaryExclusion))
    }
    markSummariesSent(destination, unsent, processed)
}
