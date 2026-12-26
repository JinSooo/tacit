package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.SummaryRecordLimits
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
        fun request(): JSONObject = JSONObject().put("device_local_audio", true)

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
    val cleanup = ExplicitCleanup.parse(send("audio.sync", ExplicitCleanup.request()))
    if (cleanup.isEmpty) return
    apply(cleanup.cutoff, cleanup.deleted.toSet())
    check(send("audio.sync.ack", cleanup.ack()).get("acknowledged") == true)
}

/** Count complete wire items, after applying the receiver's point limit. Never cut a talk to fit a mailbox. */
internal class SummaryUpload(connection: JSONObject, summarizing: Boolean, envelopeBytes: Int) {
    private val pointLimit = connection.summaryUploadPointLimit()
    private val items = JSONArray()
    val body = JSONObject().put("summarizing", summarizing).put("summaries", items)
    private var remaining = deviceBodyBudget(envelopeBytes) - body.toString().toByteArray().size

    fun add(summary: ConversationSummary): Boolean {
        val item = summary.uploadJson(pointLimit)
        val bytes = item.toString().toByteArray().size + if (items.length() == 0) 0 else 1
        if (bytes > remaining) return false
        items.put(item)
        remaining -= bytes
        return true
    }
}

internal suspend fun syncSummaryOperations(
    connection: JSONObject,
    pullBody: JSONObject,
    send: suspend (String, JSONObject) -> JSONObject,
    relay: Boolean,
    saveLimit: () -> Unit,
    receiveSummaries: (JSONObject) -> Unit,
    uploadSummaries: suspend (SummaryRecordLimits, suspend (String, JSONObject) -> JSONObject) -> Unit,
) {
    suspend fun sendAndLearn(op: String, body: JSONObject): JSONObject {
        val reply = send(op, body)
        if (connection.learnSummaryPointLimit(reply)) saveLimit()
        return reply
    }

    // Learn what this hub accepts before any upload can be acknowledged with fewer points.
    try {
        val reply = sendAndLearn("conversations", pullBody)
        receiveSummaries(reply)
        uploadSummaries(SummaryRecordLimits(reply), ::sendAndLearn)
    } catch (error: Exception) {
        if (!ignoreSummaryError(error, relay)) throw error
    }
}

private fun ignoreSummaryError(error: Exception, relay: Boolean): Boolean {
    if (error is DeviceStatus && error.status == 426) return false
    if (error is CancellationException || error is DeviceRemoved) return false
    return !relay || (error is DeviceStatus && error.status in setOf(400, 404))
}

internal suspend fun Vault.pushOwnSummaries(
    destination: SyncDestination, connection: JSONObject = requireNotNull(syncConnection()),
    limits: SummaryRecordLimits = SummaryRecordLimits(),
    envelopeBytes: Int = MAX_ENVELOPE,
    send: suspend (String, JSONObject) -> JSONObject,
) {
    val summarizing = summaryModel()?.optBoolean("enabled") == true
    val upload = SummaryUpload(connection, summarizing, envelopeBytes)
    val unsent = if (summarizing) unsentSummaries(destination, limits, upload::add) else emptyList()
    val reply = send("conversations.put", upload.body)
    val processed = (reply.getJSONArray("saved").strings() + reply.getJSONArray("stale").strings()).toSet()
    reply.optJSONArray("excluded_record_ids")?.let { ids ->
        applyChanges(destination, ids.strings().map(::summaryExclusion))
    }
    markSummariesSent(destination, unsent, processed)
}
