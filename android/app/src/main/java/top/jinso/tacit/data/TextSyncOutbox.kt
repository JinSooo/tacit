package top.jinso.tacit.data

import org.json.JSONObject

// Identity of the already validated, persisted mailbox. A change fences pending writes even
// when the hub and device stay the same. Only the network layer parses the wire configuration.
internal data class TextSyncBinding(
    val space: String, val url: String, val up: String, val down: String, val token: String,
)

internal fun JSONObject?.textSyncBinding(): TextSyncBinding? =
    this?.takeUnless { it.optBoolean("relayDisabled") }?.optJSONObject("relay")
        ?.takeIf { it.opt("sync") == true }?.let {
            TextSyncBinding(it.getString("space"), it.getString("url"), it.getString("up"),
                it.getString("down"), it.getString("token"))
        }

internal data class TextSyncState(
    val generation: String, val rev: Long, val version: String, val packet: JSONObject?,
    val guarded: Boolean = false, val attemptedAt: Long = 0L,
) {
    val deleted get() = version.isEmpty()

    fun json(): JSONObject = JSONObject().put("generation", generation).put("rev", rev).put("version", version)
        .put("packet", packet).put("guarded", guarded).put("attemptedAt", attemptedAt)

    companion object {
        fun read(json: JSONObject) = TextSyncState(json.getString("generation"), json.getLong("rev"),
            json.getString("version"), json.optJSONObject("packet"), json.opt("guarded") == true, json.optLong("attemptedAt"))
    }
}

internal data class TextSyncEntry(val root: String, val slot: String, val state: TextSyncState?, val withdraw: Boolean)
internal data class TextSyncRecord(val text: JSONObject, val up: JSONObject) {
    val version: String get() = text.getString("version_id")
    val guarded: Boolean get() = up.opt("distill_excluded") == true
}

internal interface TextSyncOutbox {
    fun entries(all: Boolean): List<TextSyncEntry>
    fun record(entry: TextSyncEntry): TextSyncRecord?
    fun prepare(entry: TextSyncEntry, next: TextSyncState, expected: TextSyncRecord?): Boolean
    fun finish(entry: TextSyncEntry, next: TextSyncState, expected: TextSyncRecord?): Boolean
    fun remove(root: String)
    fun withdraw(root: String)
    fun clear(attemptedOnly: Boolean = false)
}
