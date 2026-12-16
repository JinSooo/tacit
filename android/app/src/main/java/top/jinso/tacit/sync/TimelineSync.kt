package top.jinso.tacit.sync

import top.jinso.tacit.core.optionalString
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.TranscriptVersion
import top.jinso.tacit.core.previousTranscriptEdits
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime

internal typealias TimelineRequest = suspend (String, JSONObject) -> JSONObject
internal enum class TimelinePage { COMPLETE, MORE, RESET, REVOKED }

internal class TimelineSync(private val cache: TimelineCache, private val now: () -> Long = System::currentTimeMillis) {
    private var confirmed: ProjectionCursor? = null

    fun clear() {
        confirmed = null
        cache.clear()
    }

    fun discard() = cache.discard().also { if (!it.incomplete) confirmed = null }

    fun role(value: String?): Boolean {
        if (value == "view") return true
        clear()
        return false
    }

    /** Pull is gated by the authenticated current role, including when an old pairing is promoted. */
    suspend fun pull(role: String?, send: TimelineRequest): JSONObject? {
        if (!role(role)) return null
        var resets = 0
        var conflicts = 0
        while (true) {
            try {
                val previous = cache.cursor
                val page = send("projection.pull", previous.pullBody().put("shared_history", 1))
                when (applyPage(page, previous)) {
                    TimelinePage.REVOKED -> return null
                    TimelinePage.RESET -> if (++resets >= 3) return null
                    TimelinePage.MORE -> Unit
                    TimelinePage.COMPLETE -> {
                        acknowledge(send)
                        return page
                    }
                }
            } catch (error: DeviceStatus) {
                when (error.status) {
                    401, 403 -> clear()
                    409 -> {
                        confirmed = null
                        if (conflicts++ < 3) continue
                    }
                }
                throw error
            } catch (error: DeviceRemoved) {
                clear()
                throw error
            }
        }
    }

    fun applyPage(page: JSONObject, previous: ProjectionCursor): TimelinePage {
        val epoch = page.integer("epoch")
        val more = page.getBoolean("more")
        if (page.getBoolean("reset")) {
            if (page.optString("kind") == "projection.reset" || !more) {
                clear()
                return TimelinePage.REVOKED
            }
            confirmed = null
            cache.reset(epoch)
            return TimelinePage.RESET
        }
        cache.apply(epoch, page.integer("cursor"), page.getJSONArray("changes"), syncedAt = if (more) null else now(),
            sharedHistory = page.opt("original_prefetch") == true && page.optInt("shared_history") == 1)
        if (!more) return TimelinePage.COMPLETE
        check(cache.cursor != previous)
        return TimelinePage.MORE
    }

    fun needsAck(cursor: ProjectionCursor) = cursor.seq > 0 && cursor != confirmed

    fun confirmAck(cursor: ProjectionCursor, reply: JSONObject) {
        check(reply.getBoolean("ok"))
        confirmed = cursor
    }

    private suspend fun acknowledge(send: TimelineRequest) {
        val cursor = cache.cursor
        if (needsAck(cursor)) confirmAck(cursor, send("projection.ack", cursor.ackBody()))
    }

    /** Returns whether the message may be deleted. Urgent notices can be applied before probing the role. */
    fun push(message: JSONObject, view: Boolean): Boolean {
        val epoch = message.integer("epoch")
        when (message.getString("kind")) {
            "projection.reset" -> {
                confirmed = null
                cache.reset(epoch)
            }
            "projection.invalidate" -> cache.invalidate(epoch, message.integer("to_seq"), message.getJSONArray("items"))
            "projection.hint" -> if (cache.cursor.epoch != 0L && cache.cursor.epoch != epoch) {
                confirmed = null
                cache.reset(epoch)
            }
            "projection.delta" -> {
                val cursor = cache.cursor
                if (!view) return false
                if (cursor.epoch != 0L && cursor.epoch != epoch) {
                    confirmed = null
                    cache.reset(epoch)
                } else if (cursor.seq > 0 && message.integer("from_seq") <= cursor.seq) {
                    cache.apply(epoch, message.integer("to_seq"), message.getJSONArray("changes"))
                }
                // The scheduled pull fills any gap, selects the cold-start window, and acknowledges the cursor.
            }
        }
        return true
    }
}

internal data class TimelineOriginal(
    val id: String, val source: String, val title: String, val body: String, val start: Instant,
    val previousLines: Map<Int, String> = emptyMap(),
    /** The earliest speaker of lines whose speaker the user changed. */
    val previousSpeakers: Map<Int, String> = emptyMap(),
    // A present line index with a null value is collapsed.
    val relisten: Map<Int, String?> = emptyMap(),
    val bodyExpired: Boolean = false,
    val app: String? = null,
    val end: Instant? = null,
    val cacheable: Boolean = false,
    val bodyTruncated: Boolean = false,
    // Absent on a legacy preview. Never infer a write version from the root ID.
    val versionId: String? = null,
)

private data class TimelineOriginalVersion(
    val body: StringBuilder, val edit: TranscriptLineCorrection?, val parent: String?, val bodyExpired: Boolean,
    val bodyTruncated: Boolean,
) {
    val relisten = mutableMapOf<Int, String?>()

    fun append(page: JSONObject, readRelisten: Boolean) {
        body.append(page.getString("body"))
        if (!readRelisten) return
        val result = page.optJSONObject("relisten")?.takeIf { it.optString("revision_id") == page.getString("id") }
        val lines = result?.optJSONArray("lines") ?: return
        for (position in 0 until lines.length()) {
            val line = lines.optJSONObject(position) ?: continue
            val index = line.optInt("line_index", -1).takeIf { it >= 0 } ?: continue
            val replacement = line.opt("replacement") as? String
            if (line.opt("collapsed") == true && replacement == null) relisten[index] = null
            else if (replacement != null && replacement.isNotBlank() && '\n' !in replacement && '\r' !in replacement &&
                !line.has("collapsed")) relisten[index] = replacement
        }
    }
}

/**
 * Assemble complete versions before handing them to the caller. A corrected record shows its latest correction.
 */
internal suspend fun readTimelineOriginals(
    ids: Set<String>, pinnedVersion: String? = null, prefetch: Boolean = false, archiveForDevice: String? = null,
    localDevice: String? = archiveForDevice, send: TimelineRequest,
): List<TimelineOriginal> {
    fun start(record: JSONObject) = OffsetDateTime.parse(record.getString("t_start")).toInstant()
    var retries = 0
    while (true) {
        val records = linkedMapOf<String, TimelineOriginal>()
        val versions = mutableMapOf<String, MutableMap<Pair<Instant, String>, TimelineOriginalVersion>>()
        val uncacheable = mutableSetOf<String>()
        try {
            for (batch in ids.chunked(TIMELINE_ORIGINAL_BATCH)) {
                val body = JSONObject().put("ids", JSONArray(batch)).put("include_corrections", true)
                if (prefetch || archiveForDevice != null) body.put("exclude_body_sources", JSONArray(metadataOnlySources))
                if (prefetch) body.put("max_body_chars", PREFETCH_BODY_CHARS)
                var cursor: String? = null
                do {
                    val page = send("records.get", body.put("cursor", cursor))
                    for (record in page.getJSONArray("records").objects()) {
                        val id = record.getString("id")
                        // Corrections follow in rows of their own that carry only the record's ID.
                        val corrections = record.optJSONArray("corrections")?.objects()
                        for (version in corrections ?: listOf(record)) {
                            if (version.opt("cacheable") != true) uncacheable.add(id)
                            if (version.optBoolean("redacted_private")) continue
                            if (corrections == null && !record.canArchiveOriginal(localDevice)) uncacheable.add(id)
                            if (corrections == null) records.getOrPut(id) {
                                TimelineOriginal(id, record.getString("source"), record.optionalString("title").orEmpty(), "", start(record),
                                    app = record.optJSONObject("context")?.optionalString("app"),
                                    end = record.optionalString("t_end")?.let { OffsetDateTime.parse(it).toInstant() })
                            }
                            val key = if (corrections == null) Instant.MIN to id else start(version) to version.getString("id")
                            versions.getOrPut(id, ::mutableMapOf).getOrPut(key) {
                                TimelineOriginalVersion(StringBuilder(), TranscriptLineCorrection.read(version),
                                    version.optionalString("corrects"), version.optBoolean("body_expired") || version.optBoolean("body_omitted"),
                                    version.optBoolean("body_truncated"))
                            }.append(version, records[id]?.source == "mac.audio")
                        }
                    }
                    val next = page.optionalString("next_cursor")
                    check(next == null || next != cursor)
                    cursor = next
                } while (cursor != null)
            }
            return records.values.mapNotNull { record ->
                val available = versions.getValue(record.id)
                val current = if (pinnedVersion == null) available.maxWith(compareBy({ it.key.first }, { it.key.second }))
                    else available.entries.firstOrNull { it.key.second == pinnedVersion } ?: return@mapNotNull null
                val byId = available.entries.associate { (key, version) ->
                    key.second to TranscriptVersion(key.second, version.body.toString(), version.edit, version.parent)
                }
                val previous = previousTranscriptEdits(record.id, byId.getValue(current.key.second), byId::get)
                record.copy(body = current.value.body.toString(), previousLines = previous.texts, previousSpeakers = previous.speakers,
                    relisten = current.value.relisten.toMap(), bodyExpired = current.value.bodyExpired,
                    cacheable = record.id !in uncacheable,
                    bodyTruncated = current.value.bodyTruncated, versionId = current.key.second)
            }
        } catch (error: DeviceStatus) {
            if (error.status != 409 || retries++ >= 2) throw error
        }
    }
}
