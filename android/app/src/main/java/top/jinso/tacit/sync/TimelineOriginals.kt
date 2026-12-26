package top.jinso.tacit.sync

import android.content.Context
import android.util.AtomicFile
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import net.zetetic.database.DatabaseErrorHandler
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.data.atomicCopyPaths
import top.jinso.tacit.data.reclaimFiles
import top.jinso.tacit.data.storedBytes
import java.io.File
import java.io.FileNotFoundException
import java.security.SecureRandom
import java.time.Instant
import java.time.LocalDate
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec

internal enum class TimelineOriginalAccess { DETAIL, ASK }

internal data class TimelineOriginalSnapshot(val owner: String, val epoch: Long, val invalidation: Long)

internal const val TIMELINE_ORIGINAL_BATCH = 50
// Frequent foreground refreshes can prefill the window without downloading full long sessions.
internal const val PREFETCH_BODY_CHARS = 50_000
internal val metadataOnlySources = setOf("screen", "browser", "mac.screen", "mac.browser", "windows.screen", "windows.browser")

internal class OriginalPrefetchStopped : Exception()

internal suspend fun prefetchTimelineOriginals(
    direct: TimelineRequest?, originalReads: Mutex, missing: () -> List<String>, isCurrent: () -> Boolean,
    save: (Set<String>, List<TimelineOriginal>) -> Unit,
) {
    if (direct == null || !isCurrent()) return
    try {
        for (batch in missing().chunked(TIMELINE_ORIGINAL_BATCH)) {
            val ids = batch.toSet()
            val answered = mutableSetOf<String>()
            val records = readTimelineOriginals(ids, prefetch = true) { op, body ->
                // Release the same FIFO lock after every HTTP page so a pending detail goes next.
                val page = originalReads.withLock {
                    if (!isCurrent()) throw OriginalPrefetchStopped()
                    direct(op, body)
                }
                // A cursor conflict restarts at page one. Only count replies from the completed attempt.
                if (!body.has("cursor")) answered.clear()
                for (row in page.getJSONArray("records").objects()) answered.add(row.getString("id"))
                page.optJSONArray("missing")?.strings()?.let(answered::addAll)
                page
            }
            currentCoroutineContext().ensureActive()
            if (!isCurrent()) return
            val replied = ids.intersect(answered)
            if (replied.isNotEmpty()) save(replied, records)
        }
    } catch (_: OriginalPrefetchStopped) {
        // Ownership, projection, or the direct connection changed while queued.
    }
}

internal fun TimelineOriginal.forCache(): TimelineOriginal = if (source in metadataOnlySources) {
    copy(body = "", previousLines = emptyMap(), previousSpeakers = emptyMap(), relisten = emptyMap(), bodyExpired = true)
} else this

internal fun TimelineOriginal.retentionTime() = maxOf(start, end ?: start)

internal interface TimelineOriginalDisk : SharedTextDisk {
    fun read(owner: String, ids: Set<String>): List<TimelineOriginal>
    fun candidates(owner: String, phrase: String, after: OriginalCursor?): List<OriginalCursor>
    fun present(owner: String, ids: Set<String>): Set<String>
    fun replace(owner: String, ids: Set<String>, records: List<TimelineOriginal>, shared: Boolean = false)
    fun remove(owner: String, ids: Set<String>)
    fun prune(owner: String, oldest: Instant)
    fun compactNext(): Boolean = true
    fun storedBytes(): Long
    fun discard(): ReclaimedSpace
}

/** Access is serialized by TimelineCache, including key creation, writes and file removal. */
internal class EncryptedTimelineOriginalDisk(context: Context) : TimelineOriginalDisk, AutoCloseable {
    private val directory = File(context.noBackupFilesDir, "sync")
    private val file = File(directory, "timeline-originals.db")
    private val wrappedKey = AtomicFile(File(directory, "timeline-originals.key"))
    private val files = listOf(File(file.path + "-journal"), File(file.path + "-wal"), File(file.path + "-shm"), file) +
        atomicCopyPaths(wrappedKey.baseFile)
    private var db: SQLiteDatabase? = null
    private lateinit var storage: OriginalStorage

    override fun compactNext(): Boolean {
        if (open(create = false) == null) return true
        return storage.compactNext(file)
    }

    override fun read(owner: String, ids: Set<String>): List<TimelineOriginal> {
        if (ids.isEmpty()) return emptyList()
        val database = open(create = false) ?: return emptyList()
        val records = database.rawQuery("SELECT id,CAST(data AS BLOB) FROM originals WHERE owner=? AND id IN (SELECT value FROM json_each(?))",
            arrayOf(owner, JSONArray(ids).toString())).use { rows ->
                buildMap { while (rows.moveToNext()) put(rows.getString(0), decodeOriginal(TimelinePacking.decode(rows.getBlob(1)))) }
            }
        return ids.mapNotNull(records::get)
    }

    override fun candidates(owner: String, phrase: String, after: OriginalCursor?): List<OriginalCursor> {
        val database = open(create = false) ?: return emptyList()
        val (sql, args) = OriginalSearch.query(owner, phrase, after, storage.legacy)
        return database.rawQuery(sql, args).use { rows ->
            buildList { while (rows.moveToNext()) add(OriginalCursor(rows.getLong(1), rows.getString(0))) }
        }
    }

    override fun present(owner: String, ids: Set<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        val database = open(create = false) ?: return emptySet()
        return database.rawQuery("SELECT id FROM originals WHERE owner=? AND id IN (SELECT value FROM json_each(?))",
            arrayOf(owner, JSONArray(ids).toString())).use { rows ->
                buildSet { while (rows.moveToNext()) add(rows.getString(0)) }
            }
    }

    override fun replace(owner: String, ids: Set<String>, records: List<TimelineOriginal>, shared: Boolean) {
        val database = open(create = records.isNotEmpty()) ?: return
        database.beginTransaction()
        try {
            storage.remove(owner, ids)
            val lost = ids - records.map { it.id }.toSet()
            // A foreground read may occur between a withdrawal and its direct repair. Only
            // the archive fetch can decide that an old, now unreferenced record is really gone.
            if (lost.isNotEmpty()) database.execSQL(
                "DELETE FROM original_history WHERE owner=? AND id IN (SELECT value FROM json_each(?)) AND (ready=1 OR ?=1)",
                arrayOf<Any>(owner, JSONArray(lost).toString(), if (shared) 1 else 0))
            for (record in records) storage.insert(owner, record)
            if (shared) markReady(database, owner, records.filterNot { it.bodyTruncated }.map { it.id })
            database.setTransactionSuccessful()
        } finally {
            database.endTransaction()
        }
    }

    override fun remove(owner: String, ids: Set<String>) {
        if (ids.isEmpty()) return
        val database = open(create = false) ?: return
        database.beginTransaction()
        try {
            val args = arrayOf(owner, JSONArray(ids).toString())
            database.execSQL("UPDATE original_history SET ready=0 WHERE owner=? AND id IN (SELECT value FROM json_each(?))", args)
            storage.remove(owner, ids)
            database.setTransactionSuccessful()
        } finally {
            database.endTransaction()
        }
    }

    override fun prune(owner: String, oldest: Instant) {
        val database = open(create = false) ?: return
        database.atomic {
            storage.remove("owner=? AND until < CAST(? AS INTEGER) AND NOT EXISTS " +
                "(SELECT 1 FROM original_history h WHERE h.owner=originals.owner AND h.id=originals.id AND h.ready=1)",
                arrayOf(owner, oldest.toEpochMilli().toString()))
        }
    }

    override fun shared(owner: String, ids: Set<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        val database = open(create = false) ?: return emptySet()
        return database.rawQuery("SELECT id FROM original_history WHERE owner=? AND ready=1 AND id IN (SELECT value FROM json_each(?))",
            arrayOf(owner, JSONArray(ids).toString())).use { rows ->
                buildSet { while (rows.moveToNext()) add(rows.getString(0)) }
            }
    }

    override fun withdrawn(owner: String): Set<String> {
        val database = open(create = false) ?: return emptySet()
        return database.rawQuery("SELECT id FROM original_history WHERE owner=? AND ready=0 LIMIT 200", arrayOf(owner)).use { rows ->
            buildSet { while (rows.moveToNext()) add(rows.getString(0)) }
        }
    }

    override fun retryShared(owner: String, ids: Set<String>) {
        // Remember only the IDs the computer advertised. Never replace an already downloaded record.
        checkNotNull(open(create = true)).execSQL(
            "INSERT OR IGNORE INTO original_history(owner,id,ready) SELECT ?,value,0 FROM json_each(?)",
            arrayOf(owner, JSONArray(ids).toString()))
    }

    override fun promote(owner: String, ids: Set<String>) {
        if (ids.isEmpty()) return
        val database = open(create = false) ?: return
        val complete = mutableListOf<String>()
        forEachComplete(database, owner, ids) { id, _ -> complete.add(id) }
        markReady(database, owner, complete)
    }

    private fun markReady(database: SQLiteDatabase, owner: String, complete: List<String>) {
        if (complete.isNotEmpty()) database.execSQL("INSERT OR REPLACE INTO original_history(owner,id,ready) " +
            "SELECT owner,id,1 FROM originals WHERE owner=? AND id IN (SELECT value FROM json_each(?))",
            arrayOf(owner, JSONArray(complete).toString()))
    }

    // An interrupted scan can retry 200 large records. Keep only their headers, not hundreds
    // of expanded bodies and revision maps. Legacy TEXT and migrated BLOB rows may coexist.
    private fun forEachComplete(database: SQLiteDatabase, owner: String, ids: Set<String>,
                                visit: (String, String?) -> Unit) {
        database.rawQuery("SELECT id,CAST(data AS BLOB) FROM originals WHERE owner=? " +
            "AND id IN (SELECT value FROM json_each(?))", arrayOf(owner, JSONArray(ids).toString())).use { rows ->
            while (rows.moveToNext()) {
                val data = TimelinePacking.decode(rows.getBlob(1))
                val id = rows.getString(0)
                check(id == data.getString("id"))
                if (!data.optBoolean("bodyTruncated")) visit(id, data.optionalString("versionId"))
            }
        }
    }

    override fun versions(owner: String, ids: Set<String>): Map<String, String> {
        if (ids.isEmpty()) return emptyMap()
        val database = open(create = false) ?: return emptyMap()
        return buildMap {
            forEachComplete(database, owner, ids) { id, version -> if (version != null) put(id, version) }
        }
    }

    override fun archivedDays(owner: String): Map<LocalDate, JSONObject> {
        val database = open(create = false) ?: return emptyMap()
        return database.rawQuery("SELECT date,CAST(data AS BLOB) FROM shared_days WHERE owner=?", arrayOf(owner)).use { rows ->
            buildMap { while (rows.moveToNext()) put(LocalDate.parse(rows.getString(0)), TimelinePacking.decode(rows.getBlob(1))) }
        }
    }

    override fun updateDays(owner: String, rows: Map<LocalDate, JSONObject?>) {
        if (rows.isEmpty()) return
        val database = open(create = rows.values.any { it != null }) ?: return
        database.beginTransaction()
        try {
            for ((date, data) in rows) {
                if (data == null) database.execSQL("DELETE FROM shared_days WHERE owner=? AND date=?", arrayOf(owner, date.toString()))
                else database.execSQL("INSERT OR REPLACE INTO shared_days VALUES (?,?,?)",
                    arrayOf<Any>(owner, date.toString(), TimelinePacking.encode(data)))
            }
            database.setTransactionSuccessful()
        } finally {
            database.endTransaction()
        }
    }

    override fun scan(owner: String): TextScan {
        val database = open(create = false) ?: return TextScan()
        return database.rawQuery("SELECT cursor,since,before,days_done FROM original_scans WHERE owner=?", arrayOf(owner)).use { row ->
            if (!row.moveToFirst()) TextScan() else TextScan(row.getString(0), row.getLong(1), row.getString(2), row.getInt(3) != 0)
        }
    }

    override fun checkpoint(owner: String, scan: TextScan) {
        checkNotNull(open(create = true)).execSQL("INSERT OR REPLACE INTO original_scans VALUES (?,?,?,?,?)",
            arrayOf<Any?>(owner, scan.cursor, scan.since, scan.before, if (scan.daysDone) 1 else 0))
    }

    override fun storedBytes() = files.sumOf { it.storedBytes() }

    override fun close() {
        db?.close()
        db = null
    }

    override fun discard(): ReclaimedSpace {
        close()
        return reclaimFiles(files)
    }

    private fun open(create: Boolean): SQLiteDatabase? {
        db?.let { return it }
        val exists = file.exists()
        if (!exists && !create) return null
        check(directory.isDirectory || directory.mkdirs())
        System.loadLibrary("sqlcipher")
        val raw = databaseKey(exists)
        val key = try { rawSqlCipherKey(raw) } finally { raw.fill(0) }
        val database = try {
            SQLiteDatabase.openOrCreateDatabase(file, key, null, DatabaseErrorHandler { _, error -> throw error })
        } finally {
            key.fill(0)
        }
        try {
            database.rawQuery("PRAGMA secure_delete = ON", emptyArray<String>()).use { check(it.moveToFirst() && it.getInt(0) == 1) }
            database.rawQuery("PRAGMA journal_mode = DELETE", emptyArray<String>()).use {
                check(it.moveToFirst() && it.getString(0).equals("delete", ignoreCase = true))
            }
            database.execSQL("CREATE TABLE IF NOT EXISTS originals (owner TEXT NOT NULL, id TEXT NOT NULL, " +
                "until INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, id))")
            database.execSQL("CREATE INDEX IF NOT EXISTS original_expiration ON originals(owner, until)")
            database.execSQL("CREATE TABLE IF NOT EXISTS original_history (owner TEXT NOT NULL, id TEXT NOT NULL, " +
                "ready INTEGER NOT NULL, PRIMARY KEY(owner,id))")
            database.execSQL("CREATE INDEX IF NOT EXISTS original_withdrawn ON original_history(owner) WHERE ready=0")
            database.execSQL("CREATE TABLE IF NOT EXISTS original_scans (owner TEXT PRIMARY KEY, cursor TEXT, " +
                "since INTEGER NOT NULL, before TEXT, days_done INTEGER NOT NULL)")
            database.execSQL("CREATE TABLE IF NOT EXISTS shared_days (owner TEXT NOT NULL, date TEXT NOT NULL, " +
                "data TEXT NOT NULL, PRIMARY KEY(owner,date))")
            storage = OriginalStorage(database)
        } catch (error: Exception) {
            database.close()
            throw error
        }
        db = database
        return database
    }

    private fun databaseKey(databaseExists: Boolean): ByteArray {
        val alias = "tacit.timeline-originals.v1"
        val wrapped = try { wrappedKey.readFully() } catch (_: FileNotFoundException) { null }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        if (wrapped != null) {
            require(wrapped.size == 60)
            cipher.init(Cipher.DECRYPT_MODE, timelineKey(alias, create = false), GCMParameterSpec(128, wrapped, 0, 12))
            return cipher.doFinal(wrapped, 12, wrapped.size - 12)
        }
        check(!databaseExists)
        cipher.init(Cipher.ENCRYPT_MODE, timelineKey(alias, create = true))
        val output = wrappedKey.startWrite()
        val raw = ByteArray(32).also(SecureRandom()::nextBytes)
        try {
            output.write(cipher.iv + cipher.doFinal(raw))
            wrappedKey.finishWrite(output)
        } catch (error: Exception) {
            wrappedKey.failWrite(output)
            raw.fill(0)
            throw error
        }
        return raw
    }
}

private fun rawSqlCipherKey(raw: ByteArray): ByteArray {
    val digits = "0123456789abcdef"
    val key = ByteArray(2 * raw.size + 3)
    key[0] = 'x'.code.toByte()
    key[1] = '\''.code.toByte()
    for ((index, byte) in raw.withIndex()) {
        val value = byte.toInt() and 0xff
        key[2 + index * 2] = digits[value shr 4].code.toByte()
        key[3 + index * 2] = digits[value and 0xf].code.toByte()
    }
    key[key.lastIndex] = key[1]
    return key
}

internal fun TimelineOriginal.encode() = JSONObject().put("id", id).put("source", source).put("title", title)
    .put("body", body).put("start", start.toString()).put("end", end?.toString()).put("app", app)
    .put("previousLines", previousLines.toJson()).put("previousSpeakers", previousSpeakers.toJson())
    .put("relisten", relisten.toJson()).put("bodyExpired", bodyExpired)
    .put("bodyTruncated", bodyTruncated).put("versionId", versionId)

private fun Map<Int, String?>.toJson() = JSONObject().apply {
    for ((line, text) in this@toJson) put(line.toString(), text ?: JSONObject.NULL)
}

internal fun decodeOriginal(data: JSONObject) = TimelineOriginal(data.getString("id"), data.getString("source"),
    data.getString("title"), data.getString("body"), Instant.parse(data.getString("start")),
    data.getJSONObject("previousLines").texts(), data.getJSONObject("previousSpeakers").texts(),
    data.getJSONObject("relisten").let { json -> json.keys().asSequence().associate { it.toInt() to json.optionalString(it) } },
    data.getBoolean("bodyExpired"), data.optionalString("app"), data.optionalString("end")?.let(Instant::parse),
    cacheable = true, bodyTruncated = data.optBoolean("bodyTruncated"), versionId = data.optionalString("versionId"))

private fun JSONObject.texts() = keys().asSequence().associate { it.toInt() to getString(it) }
