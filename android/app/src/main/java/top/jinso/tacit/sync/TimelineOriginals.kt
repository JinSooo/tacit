package top.jinso.tacit.sync

import android.content.Context
import android.util.AtomicFile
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
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec

internal enum class TimelineOriginalAccess { DETAIL, ASK }

internal data class TimelineOriginalSnapshot(val owner: String, val epoch: Long, val invalidation: Long)

internal const val TIMELINE_ORIGINAL_BATCH = 50
// Frequent foreground refreshes can prefill the window without downloading full long sessions.
internal const val PREFETCH_BODY_CHARS = 50_000
internal val metadataOnlySources = setOf("screen", "browser", "mac.screen", "mac.browser", "windows.screen", "windows.browser")

private class OriginalPrefetchStopped : Exception()

internal suspend fun prefetchTimelineOriginals(
    direct: TimelineRequest?, originalReads: Mutex, missing: () -> List<String>, isCurrent: () -> Boolean,
    save: (Set<String>, List<TimelineOriginal>) -> Unit,
) {
    if (direct == null || !isCurrent()) return
    try {
        for (batch in missing().chunked(TIMELINE_ORIGINAL_BATCH)) {
            val ids = batch.toSet()
            val records = readTimelineOriginals(ids, prefetch = true) { op, body ->
                // Release the same FIFO lock after every HTTP page so a pending detail goes next.
                originalReads.withLock {
                    if (!isCurrent()) throw OriginalPrefetchStopped()
                    direct(op, body)
                }
            }
            if (!isCurrent()) return
            save(ids, records)
        }
    } catch (_: OriginalPrefetchStopped) {
        // Ownership, projection, or the direct connection changed while queued.
    }
}

internal fun TimelineOriginal.forCache(): TimelineOriginal = if (source in metadataOnlySources) {
    copy(body = "", previousLines = emptyMap(), previousSpeakers = emptyMap(), relisten = emptyMap(), bodyExpired = true)
} else this

internal fun TimelineOriginal.retentionTime() = maxOf(start, end ?: start)

internal interface TimelineOriginalDisk {
    fun read(owner: String, ids: Set<String>): List<TimelineOriginal>
    fun present(owner: String, ids: Set<String>): Set<String>
    fun replace(owner: String, ids: Set<String>, records: List<TimelineOriginal>)
    fun remove(owner: String, ids: Set<String>)
    fun prune(owner: String, oldest: Instant)
    fun storedBytes(): Long
    fun discard(): ReclaimedSpace
}

/** Access is serialized by TimelineCache, including key creation, writes and file removal. */
internal class EncryptedTimelineOriginalDisk(context: Context) : TimelineOriginalDisk {
    private val directory = File(context.noBackupFilesDir, "sync")
    private val file = File(directory, "timeline-originals.db")
    private val wrappedKey = AtomicFile(File(directory, "timeline-originals.key"))
    private val files = listOf(File(file.path + "-journal"), File(file.path + "-wal"), File(file.path + "-shm"), file) +
        atomicCopyPaths(wrappedKey.baseFile)
    private var db: SQLiteDatabase? = null

    override fun read(owner: String, ids: Set<String>): List<TimelineOriginal> {
        if (ids.isEmpty()) return emptyList()
        val database = open(create = false) ?: return emptyList()
        val records = database.rawQuery("SELECT id,data FROM originals WHERE owner=? AND id IN (SELECT value FROM json_each(?))",
            arrayOf(owner, JSONArray(ids).toString())).use { rows ->
                buildMap { while (rows.moveToNext()) put(rows.getString(0), decodeOriginal(JSONObject(rows.getString(1)))) }
            }
        return ids.mapNotNull(records::get)
    }

    override fun present(owner: String, ids: Set<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        val database = open(create = false) ?: return emptySet()
        return database.rawQuery("SELECT id FROM originals WHERE owner=? AND id IN (SELECT value FROM json_each(?))",
            arrayOf(owner, JSONArray(ids).toString())).use { rows ->
                buildSet { while (rows.moveToNext()) add(rows.getString(0)) }
            }
    }

    override fun replace(owner: String, ids: Set<String>, records: List<TimelineOriginal>) {
        val database = open(create = records.isNotEmpty()) ?: return
        database.beginTransaction()
        try {
            remove(owner, ids - records.map { it.id }.toSet())
            for (record in records) database.execSQL("INSERT OR REPLACE INTO originals VALUES (?,?,?,?)",
                arrayOf<Any>(owner, record.id, record.retentionTime().toEpochMilli(), record.encode().toString()))
            database.setTransactionSuccessful()
        } finally {
            database.endTransaction()
        }
    }

    override fun remove(owner: String, ids: Set<String>) {
        if (ids.isEmpty()) return
        open(create = false)?.execSQL("DELETE FROM originals WHERE owner=? AND id IN (SELECT value FROM json_each(?))",
            arrayOf(owner, JSONArray(ids).toString()))
    }

    override fun prune(owner: String, oldest: Instant) {
        open(create = false)?.execSQL("DELETE FROM originals WHERE owner=? AND until < ?",
            arrayOf<Any>(owner, oldest.toEpochMilli()))
    }

    override fun storedBytes() = files.sumOf { it.storedBytes() }

    override fun discard(): ReclaimedSpace {
        db?.close()
        db = null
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
    .put("bodyTruncated", bodyTruncated)

private fun Map<Int, String?>.toJson() = JSONObject().apply {
    for ((line, text) in this@toJson) put(line.toString(), text ?: JSONObject.NULL)
}

internal fun decodeOriginal(data: JSONObject) = TimelineOriginal(data.getString("id"), data.getString("source"),
    data.getString("title"), data.getString("body"), Instant.parse(data.getString("start")),
    data.getJSONObject("previousLines").texts(), data.getJSONObject("previousSpeakers").texts(),
    data.getJSONObject("relisten").let { json -> json.keys().asSequence().associate { it.toInt() to json.optionalString(it) } },
    data.getBoolean("bodyExpired"), data.optionalString("app"), data.optionalString("end")?.let(Instant::parse),
    cacheable = true, bodyTruncated = data.optBoolean("bodyTruncated"))

private fun JSONObject.texts() = keys().asSequence().associate { it.toInt() to getString(it) }
