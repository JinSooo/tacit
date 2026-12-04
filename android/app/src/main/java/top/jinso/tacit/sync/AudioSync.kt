package top.jinso.tacit.sync

import top.jinso.tacit.audio.voiceprint
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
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

internal suspend fun Vault.pushOwnSummaries(destination: SyncDestination, send: suspend (String, JSONObject) -> JSONObject) {
    val summarizing = summaryModel()?.optBoolean("enabled") == true
    val unsent = if (summarizing) unsentSummaries(destination) else emptyList()
    val reply = send("conversations.put", JSONObject().put("summarizing", summarizing).put("summaries", JSONArray(unsent.map { summary ->
        JSONObject().put("id", summary.id).put("record_ids", JSONArray(summary.recordIds)).put("title", summary.title)
            .put("summary", summary.summary).put("points", JSONArray(summary.points))
    })))
    val processed = (reply.getJSONArray("saved").strings() + reply.getJSONArray("stale").strings()).toSet()
    reply.optJSONArray("excluded_record_ids")?.let { ids ->
        applyChanges(destination, ids.strings().map(::summaryExclusion))
    }
    markSummariesSent(destination, unsent, processed)
}
