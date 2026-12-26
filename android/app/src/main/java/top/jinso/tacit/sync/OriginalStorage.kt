package top.jinso.tacit.sync

import java.io.File
import java.io.IOException
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONArray

internal inline fun <T> SQLiteDatabase.atomic(block: () -> T): T {
    beginTransaction()
    try {
        val result = block()
        setTransactionSuccessful()
        return result
    } finally { endTransaction() }
}

/**
 * A TEXT row is the legacy JSON. A BLOB is a migrated row, including when compression
 * would not save bytes. The old index stays complete and searchable until the last batch
 * commits. No second database, exported plaintext or persistent list of record IDs.
 * All access, including one batch of maintenance at a time, is serialized by TimelineCache.
 */
internal class OriginalStorage(private val db: SQLiteDatabase) {
    private fun exists(table: String) = db.rawQuery(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", arrayOf(table)
    ).use { it.moveToFirst() }

    private fun scalar(sql: String) = db.compileStatement(sql).use { it.simpleQueryForLong() }
    var legacy = exists("original_fts")
        private set
    private var after = 0L

    init {
        if (!exists("packed_fts")) db.atomic {
            db.execSQL("DROP TRIGGER IF EXISTS original_insert")
            db.execSQL("DROP TRIGGER IF EXISTS original_delete")
            OriginalSearch.create { db.execSQL(it) }
            if (!legacy && scalar("SELECT EXISTS(SELECT 1 FROM originals)") != 0L) {
                // Older installs can predate offline search altogether.
                db.execSQL("CREATE VIRTUAL TABLE original_fts USING fts5(text,content='',tokenize='trigram')")
                db.execSQL("CREATE VIRTUAL TABLE original_terms USING fts5vocab(original_fts,'instance')")
                db.execSQL("INSERT INTO original_fts(original_fts,rank) VALUES('secure-delete',1)")
                db.rawQuery("SELECT rowid,CAST(data AS BLOB) FROM originals", emptyArray<String>()).use { rows ->
                    while (rows.moveToNext()) edit(rows.getLong(0), row(rows.getBlob(1)), old = true)
                }
                legacy = true
            }
        }
    }

    private fun row(bytes: ByteArray) = decodeOriginal(TimelinePacking.decode(bytes))

    private fun edit(id: Long, row: TimelineOriginal, old: Boolean = false, delete: Boolean = false) {
        db.execSQL(OriginalSearch.edit(old, delete), arrayOf<Any>(id, OriginalSearch.text(row)))
    }

    fun insert(owner: String, record: TimelineOriginal) {
        val id = db.compileStatement("INSERT INTO originals(owner,id,until,data) VALUES(?,?,?,?)").use {
            it.bindString(1, owner)
            it.bindString(2, record.id)
            it.bindLong(3, record.retentionTime().toEpochMilli())
            it.bindBlob(4, TimelinePacking.encode(record.encode()))
            it.executeInsert()
        }
        check(id > 0)
        edit(id, record)
        if (legacy) edit(id, record, old = true)
    }

    /** A contentless index requires the original tokens on delete. Don't use FTS tombstones:
     * they can leave the old words in index pages after a withdrawal. */
    fun remove(where: String, args: Array<String>) {
        db.rawQuery("SELECT rowid,CAST(data AS BLOB),typeof(data) FROM originals WHERE $where", args).use { rows ->
            while (rows.moveToNext()) {
                val record = row(rows.getBlob(1))
                if (rows.getString(2) == "blob") edit(rows.getLong(0), record, delete = true)
                if (legacy) edit(rows.getLong(0), record, old = true, delete = true)
            }
        }
        db.execSQL("DELETE FROM originals WHERE $where", args)
    }

    fun remove(owner: String, ids: Set<String>) {
        remove("owner=? AND id IN (SELECT value FROM json_each(?))", arrayOf(owner, JSONArray(ids).toString()))
    }

    private fun batch(table: String, cursor: Long): Long? {
        val rows = db.rawQuery("SELECT rowid,CAST(data AS BLOB) FROM $table " +
            "WHERE rowid>CAST(? AS INTEGER) AND typeof(data)='text' ORDER BY rowid LIMIT 64",
            arrayOf(cursor.toString())).use { rows ->
            buildList {
                var bytes = 0
                while (bytes < 1_048_576 && rows.moveToNext()) {
                    val data = rows.getBlob(1)
                    add(rows.getLong(0) to data)
                    bytes += data.size
                }
            }
        }
        if (rows.isEmpty()) return null
        db.atomic {
            for ((id, raw) in rows) {
                val packed = TimelinePacking.pack(raw)
                check(TimelinePacking.unpack(packed).contentEquals(raw))
                if (table == "originals") edit(id, row(raw))
                db.execSQL("UPDATE $table SET data=? WHERE rowid=?", arrayOf<Any>(packed, id))
            }
        }
        return rows.last().first
    }

    /** Drop the previous index only when every record is in the new one. VACUUM is
     * outside the transaction and can be retried after interruption or low disk space. */
    fun compactNext(file: File): Boolean {
        if (legacy) {
            if (file.usableSpace < file.length() + 64L * 1024 * 1024) throw IOException("Cache migration needs space")
            val last = batch("originals", after)
            if (last != null) { after = last; return false }
            if (batch("shared_days", 0L) != null) return false
            db.atomic {
                check(scalar("SELECT EXISTS(SELECT 1 FROM originals WHERE typeof(data)='text')") == 0L)
                db.execSQL("DROP TABLE original_terms")
                db.execSQL("DROP TABLE original_fts")
                db.execSQL("PRAGMA user_version=1")
            }
            legacy = false
        }
        val pages = scalar("PRAGMA page_count")
        val free = scalar("PRAGMA freelist_count")
        val migrated = scalar("PRAGMA user_version") == 1L
        if (!migrated && (free < 1024 || free * 4 < pages)) return true
        if (free > 0) {
            if (file.usableSpace < file.length() * 2 + 64L * 1024 * 1024) throw IOException("Cache vacuum needs space")
            db.execSQL("VACUUM")
        }
        if (migrated) db.execSQL("PRAGMA user_version=2")
        return true
    }
}
