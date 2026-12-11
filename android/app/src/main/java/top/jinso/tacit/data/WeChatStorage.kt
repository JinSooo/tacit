package top.jinso.tacit.data

import org.json.JSONObject
import top.jinso.tacit.core.optionalString

/** Additive migration: older records keep their columns and wire bytes. */
internal fun migrateWeChatStorage(hasColumn: (String) -> Boolean, execute: (String) -> Unit) {
    for (column in listOf("chat", "extra")) {
        if (!hasColumn(column)) execute("ALTER TABLE records ADD COLUMN $column TEXT")
    }
    execute("CREATE TABLE IF NOT EXISTS wechat_import_memory(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
    execute("CREATE TABLE IF NOT EXISTS wechat_import_batches(ref TEXT PRIMARY KEY)")
}

internal fun weChatPairing(connection: JSONObject?): SyncDestination? {
    // On older pairings the stored role is absent. Every Android pairing role allows ingest.
    val role = connection?.optionalString("role")
    return connection.liveDestination()?.takeIf { role == null || role in setOf("collect", "view", "admin") }
}
