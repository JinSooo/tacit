package top.jinso.tacit.data

import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONObject

/** Lives inside the SQLCipher Vault. Only diagnostic IDs, times and registered attributes enter history. */
internal class RecentOperationStore(private val db: SQLiteDatabase, private val limit: Int = RECENT_OPERATION_LIMIT) {
    init {
        db.execSQL("""CREATE TABLE IF NOT EXISTS recent_operations(
            id TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL)""")
        db.execSQL("CREATE INDEX IF NOT EXISTS recent_operations_time ON recent_operations(at)")
        db.execSQL("""CREATE TABLE IF NOT EXISTS recent_operation_delivery(
            id TEXT PRIMARY KEY NOT NULL, scope TEXT NOT NULL)""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS recent_operation_gap(
            slot INTEGER PRIMARY KEY CHECK(slot=1), at INTEGER NOT NULL)""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS recent_operation_relay(
            scope TEXT PRIMARY KEY NOT NULL, expires INTEGER NOT NULL, data TEXT NOT NULL)""")
    }

    fun write(event: RecentOperation, pendingScope: String?, now: Long, gapAt: Long?) {
        if (event.at > recentOperationCutoff(now)) {
            db.execSQL("INSERT INTO recent_operations VALUES(?,?,?,?)",
                arrayOf<Any>(event.id, event.at, event.observation.kind.wire, event.observation.wire))
            if (pendingScope != null) {
                db.execSQL("INSERT INTO recent_operation_delivery VALUES(?,?)", arrayOf(event.id, pendingScope))
            }
        }
        prune(now, gapAt)
    }

    fun prune(now: Long, gapAt: Long? = null) {
        val cutoff = recentOperationCutoff(now).toString()
        val expired = db.delete("recent_operations", "at<=?", arrayOf(cutoff))
        val clippedAt = boundRecentOperationRows(limit, newestAtOffset = { offset ->
            db.rawQuery("SELECT at FROM recent_operations ORDER BY at DESC, rowid DESC LIMIT 1 OFFSET ?",
                arrayOf(offset.toString())).use { if (it.moveToFirst()) it.getLong(0) else null }
        }, dropFromOffset = { offset ->
            db.execSQL("""DELETE FROM recent_operations WHERE rowid IN (
                SELECT rowid FROM recent_operations ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?)""",
                arrayOf(offset))
        })
        if (clippedAt != null || expired > 0) {
            db.execSQL("DELETE FROM recent_operation_delivery WHERE id NOT IN (SELECT id FROM recent_operations)")
        }
        recentOperationGap(now, clippedAt, gapAt)?.let {
            db.execSQL("""INSERT INTO recent_operation_gap VALUES(1,?)
                ON CONFLICT(slot) DO UPDATE SET at=max(at, excluded.at)""", arrayOf(it))
        }
        db.delete("recent_operation_gap", "at<=?", arrayOf(cutoff))
        db.delete("recent_operation_relay", "expires<=?", arrayOf(now.toString()))
    }

    fun snapshot(now: Long, gapAt: Long?): RecentOperationsSnapshot {
        prune(now, gapAt)
        val missing = db.rawQuery("SELECT at FROM recent_operation_gap", emptyArray<String>()).use {
            if (it.moveToFirst()) it.getLong(0) else null
        }
        return RecentOperationsSnapshot(now,
            events("SELECT id, at, kind, value FROM recent_operations ORDER BY at DESC, rowid DESC"), missing)
    }

    fun batch(scope: String, now: Long, limit: Int): OperationBatch? {
        prune(now)
        val batch = events("""SELECT r.id, at, kind, value FROM recent_operations r JOIN recent_operation_delivery d
            ON d.id=r.id WHERE d.scope=? ORDER BY at, r.rowid LIMIT ?""", arrayOf(scope, limit.toString()))
        return batch.takeIf { it.isNotEmpty() }?.let { OperationBatch(it.map(RecentOperation::wire), emptyList()) }
    }

    fun acknowledge(scope: String, batch: OperationBatch) {
        for (event in batch.events) {
            db.delete("recent_operation_delivery", "scope=? AND id=?", arrayOf(scope, event.getString("trace_key")))
        }
    }

    fun binding(scope: String?) {
        for (table in listOf("recent_operation_delivery", "recent_operation_relay")) {
            db.delete(table, scope?.let { "scope<>?" }, scope?.let { arrayOf(it) })
        }
    }

    fun relay(scope: String): JSONObject? =
        db.rawQuery("SELECT data FROM recent_operation_relay WHERE scope=?", arrayOf(scope)).use {
            if (it.moveToFirst()) JSONObject(it.getString(0)) else null
        }

    fun saveRelay(scope: String, value: JSONObject?, expires: Long = 0) {
        if (value == null) db.delete("recent_operation_relay", "scope=?", arrayOf(scope))
        else db.execSQL("INSERT OR REPLACE INTO recent_operation_relay VALUES(?,?,?)", arrayOf<Any>(scope, expires, value.toString()))
    }

    private fun events(sql: String, args: Array<String> = emptyArray()): List<RecentOperation> =
        db.rawQuery(sql, args).use { rows ->
            buildList {
                while (rows.moveToNext()) {
                    add(RecentOperation(rows.getLong(1), RecentObservation.read(rows.getString(2), rows.getString(3)), rows.getString(0)))
                }
            }
        }
}
