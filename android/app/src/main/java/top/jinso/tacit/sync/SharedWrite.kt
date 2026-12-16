package top.jinso.tacit.sync

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.Secrets
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.SharedGrant
import top.jinso.tacit.data.sharedGrant
import java.io.IOException

/** Only a fresh authenticated role response may supply a grant. Older hubs omit it. */
internal fun JSONObject.applySharedAccess(reply: JSONObject): Boolean {
    val previous = sharedGrant()
    val value = reply.opt("shared_revision").takeIf { reply.optionalString("role") == "view" && (it is Long || it is Int) }
    put("shared_revision", value)
    if (sharedGrant() == null) remove("shared_revision")
    return previous != sharedGrant()
}

/** Both routes recheck the grant on authenticated view pages, including a downgrade between probe and pull. */
internal fun JSONObject.applySharedPage(page: JSONObject): Boolean = !page.optBoolean("reset") &&
    applySharedAccess(JSONObject().put("role", "view").put("shared_revision", page.opt("shared_revision")))

internal enum class WriteOutcome { ACCEPTED, REVOKED, CONFLICT, GONE, REJECTED, LIMITED }

internal val TimelineOriginal.canManageText: Boolean get() =
    cacheable && versionId != null && !bodyTruncated && !bodyExpired && source !in metadataOnlySources &&
        source != "manual.correction" && source != "mac.app" && source != "android.usage"

/** Keep the exact text version, membership and grant that the user inspected, through offline retries. */
internal class SharedWrite private constructor(val grant: SharedGrant, private val wire: JSONObject) {
    val id: String get() = wire.getString("mutation_id")
    val action: String get() = wire.getString("action")
    val text: String? get() = wire.optionalString("text") ?: wire.optionalString("description")
    val roots: Set<String> get() = wire.optJSONArray("record_ids")?.strings()?.toSet() ?: setOf(wire.getString("record_id"))
    val segment: String? get() = wire.optionalString("id")?.let { wire.getString("date") + "/" + it }
    val isMark get() = action == "quote-marks.set"
    val isDeletion get() = action.endsWith(".delete")

    fun serialized() = JSONObject().put("hub", grant.destination.hub).put("device", grant.destination.device)
        .put("wire", wire).toString()

    suspend fun send(current: SharedGrant?, sender: TimelineRequest): WriteOutcome {
        if (grant != current) return WriteOutcome.REVOKED
        try {
            val response = sender("shared.write", JSONObject(wire.toString()))
            if (response.opt("accepted") != true) throw IOException("Missing shared write acknowledgement")
            return WriteOutcome.ACCEPTED
        } catch (error: DeviceStatus) {
            return when (error.status) {
                403 -> WriteOutcome.REVOKED
                404 -> WriteOutcome.GONE
                409 -> WriteOutcome.CONFLICT
                // A rejected remote delete exceeds the safety budget. Do not schedule it for later.
                429 -> if (isDeletion) WriteOutcome.LIMITED else throw error
                400, 413, 422 -> WriteOutcome.REJECTED
                else -> throw error
            }
        }
    }

    companion object {
        fun parse(data: String): SharedWrite {
            val stored = JSONObject(data)
            val wire = stored.getJSONObject("wire")
            val destination = SyncDestination(stored.getString("hub"), stored.getString("device"))
            return SharedWrite(SharedGrant(destination, wire.integer("shared_revision")), wire)
        }

        private fun create(grant: SharedGrant, action: String, body: JSONObject) = SharedWrite(grant,
            body.put("action", action).put("shared_revision", grant.revision).put("mutation_id", Ids.next()))

        private fun original(record: TimelineOriginal): JSONObject {
            require(record.canManageText)
            return JSONObject().put("record_id", record.id).put("version_id", record.versionId)
        }

        fun correct(grant: SharedGrant, record: TimelineOriginal, text: String): SharedWrite {
            require(text.isNotBlank() && text != record.body && text.codePointCount(0, text.length) <= 200_000)
            return create(grant, "record.correct", original(record).put("text", Secrets.redact(text).text))
        }

        fun delete(grant: SharedGrant, record: TimelineOriginal) = create(grant, "record.delete", original(record))

        fun mark(grant: SharedGrant, record: TimelineOriginal, start: Int, end: Int, marked: Boolean): SharedWrite {
            fun split(at: Int) = at > 0 && at < record.body.length && record.body[at].isLowSurrogate() &&
                record.body[at - 1].isHighSurrogate()
            require(start >= 0 && end in (start + 1)..record.body.length && end - start <= 4096 &&
                !split(start) && !split(end) && record.body.substring(start, end).isNotBlank())
            return create(grant, "quote-marks.set", original(record).put("start", start).put("end", end).put("marked", marked))
        }

        fun segment(grant: SharedGrant, segment: LocalTimelineItem, versions: Map<String, String>, description: String?): SharedWrite {
            val item = segment.item
            require(!item.focus && item.recordIds.isNotEmpty())
            val body = JSONObject().put("date", segment.canonicalDate.toString()).put("id", item.id)
                .put("t_start", item.start.toString()).put("record_ids", JSONArray(item.recordIds))
                .put("version_ids", JSONArray(item.recordIds.map(versions::getValue))).put("expected_description", item.description)
            if (description == null) return create(grant, "segment.delete", body)
            val text = description.trim()
            require(text.isNotBlank() && text != item.description && text.codePointCount(0, text.length) <= 160 &&
                text.none { it.code < 32 || it.code == 127 })
            return create(grant, "segment.correct", body.put("description", Secrets.redact(text).text))
        }
    }
}

internal fun Vault.pendingSharedWrites(blocked: Boolean = false, limit: Int = 10): List<SharedWrite> {
    val grant = syncConnection().sharedGrant() ?: return emptyList()
    return pendingEdits(blocked, limit).map(SharedWrite::parse).filter { it.grant == grant }
}

internal fun Vault.queueSharedWrite(write: SharedWrite, replaces: String? = null): Boolean =
    queueEdit(write.grant, write.id, write.roots, write.serialized(), replaces)

internal fun Vault.finishSharedWrite(write: SharedWrite, blocked: Boolean = false) =
    finishEdit(write.grant, write.id, blocked)
