package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.learnSummaryPointLimit
import top.jinso.tacit.data.summaryUploadPointLimit
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime

/**
 * A computer's explicit audio cleanup (docs/contracts.md §5.4). Only `purge_before` and `delete_conversations` are
 * read; an older hub's `retention_days`, `voiceprint` and `sample_requests` never change this phone.
 */
internal data class ExplicitCleanup(val purgeBefore: String?, val deleted: List<String>) {
    val cutoff: Instant? = purgeBefore?.let { OffsetDateTime.parse(it).toInstant() }
    val isEmpty: Boolean get() = purgeBefore == null && deleted.isEmpty()

    companion object {
        /** The new request; an older hub that rejects it is asked again with [LEGACY_REQUEST]. */
        fun request(): JSONObject = JSONObject().put("device_local_audio", true)
        val LEGACY_REQUEST: JSONObject get() = JSONObject()

        fun parse(body: JSONObject): ExplicitCleanup {
            val purge = body.optionalString("purge_before")
            val deleted = body.getJSONArray("delete_conversations").strings().also { refs ->
                require(refs.all { it.isNotBlank() && it.length <= 512 })
            }
            return ExplicitCleanup(purge, deleted)
        }
    }

    fun ack(): JSONObject = JSONObject().put("purged_at", purgeBefore).put("deleted", JSONArray(deleted))
}

/** Poll every round, but acknowledge only explicit work that was safely applied on this phone. */
internal suspend fun syncExplicitCleanup(
    send: suspend (String, JSONObject) -> JSONObject,
    apply: (Instant?, Set<String>) -> Unit,
) {
    val cleanup = ExplicitCleanup.parse(sendWithCapability(send, "audio.sync", ExplicitCleanup.request(), "device_local_audio"))
    if (cleanup.isEmpty) return
    apply(cleanup.cutoff, cleanup.deleted.toSet())
    check(send("audio.sync.ack", cleanup.ack()).get("acknowledged") == true)
}

/**
 * Sends a read-only request that carries one new capability flag. Only an explicit rejection of the request
 * (400) is retried once without the flag, keeping every other field; removal, auth and network errors pass through.
 */
internal suspend fun sendWithCapability(
    send: suspend (String, JSONObject) -> JSONObject, op: String, body: JSONObject, flag: String,
): JSONObject = try {
    send(op, body)
} catch (error: DeviceStatus) {
    if (error.status != 400 || !body.has(flag)) throw error
    send(op, JSONObject(body.toString()).apply { remove(flag) })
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
        receiveSummaries(sendWithCapability({ op, body -> sendAndLearn(op, body) }, "conversations", pullBody, "device_local_summary"))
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
