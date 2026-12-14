package top.jinso.tacit.audio

import android.util.Log
import net.zetetic.database.DatabaseErrorHandler
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONObject
import java.io.Closeable
import java.io.File
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** One clip's metadata. [json] is stored verbatim, so a digest over it is stable across reads. */
internal data class ClipRow(val id: String, val start: Long, val conversation: String, val json: String) {
    constructor(clip: JSONObject, json: String = clip.toString()) :
        this(clip.audioClipId(), clip.getLong("start"), clip.optString("conversation"), json)
}
internal data class SpeakerRow(val id: String, val order: Long, val json: String) {
    constructor(speaker: JSONObject) : this(speaker.getString("id"), speaker.optLong("order"), speaker.toString())
}
internal data class TranscriptRow(
    val recordId: String, val clipId: String, val conversationId: String, val start: Long, val end: Long, val json: String,
) {
    constructor(row: JSONObject, json: String = row.toString()) : this(row.getString("recordId"), row.getString("clipId"),
        row.getString("conversationId"), row.getLong("start"), row.getLong("end"), json)
}
internal data class ConversationRow(val id: String, val json: String)

/** What the first screen needs from a transcript: no utterances, so the read stays on the narrow index. */
internal data class TranscriptHead(
    val seq: Long, val recordId: String, val clipId: String, val conversationId: String, val start: Long, val end: Long,
) {
    fun json(): JSONObject = JSONObject().put("recordId", recordId).put("clipId", clipId)
        .put("conversationId", conversationId).put("start", start).put("end", end)
}

/** Everything in the index, in the order the in-memory lists keep. */
internal class AudioIndexRows(
    val clips: List<ClipRow>, val speakers: List<SpeakerRow>, val transcripts: List<TranscriptRow>,
    val conversations: List<ConversationRow>, val state: Map<String, String>,
)

/** One transaction. Removals apply before upserts; [clearClips] and [clearSpeakers] empty the table first. */
internal class AudioIndexChange {
    var clearClips = false
    var clearSpeakers = false
    val clips = LinkedHashMap<String, ClipRow>()
    val removedClips = LinkedHashSet<String>()
    val speakers = LinkedHashMap<String, SpeakerRow>()
    val removedSpeakers = LinkedHashSet<String>()
    val transcripts = LinkedHashMap<String, TranscriptRow>()
    val removedTranscripts = LinkedHashSet<String>()
    val conversations = LinkedHashMap<String, ConversationRow>()
    val removedConversations = LinkedHashSet<String>()
    /** Head entries other than clips, voices, transcripts and conversations; null removes one. */
    val state = LinkedHashMap<String, String?>()

    fun clip(row: ClipRow) { removedClips -= row.id; clips[row.id] = row }
    fun speaker(row: SpeakerRow) { removedSpeakers -= row.id; speakers[row.id] = row }
    fun transcript(row: TranscriptRow) { removedTranscripts -= row.recordId; transcripts[row.recordId] = row }
    fun conversation(row: ConversationRow) { removedConversations -= row.id; conversations[row.id] = row }

    val isEmpty get() = !clearClips && !clearSpeakers && clips.isEmpty() && removedClips.isEmpty() &&
        speakers.isEmpty() && removedSpeakers.isEmpty() && transcripts.isEmpty() && removedTranscripts.isEmpty() &&
        conversations.isEmpty() && removedConversations.isEmpty() && state.isEmpty()
    /** Whether old text or voices leave the file; [AudioIndexDb.write] then also flushes the write-ahead log. */
    val removes get() = clearClips || clearSpeakers || removedClips.isNotEmpty() || removedSpeakers.isNotEmpty() ||
        removedTranscripts.isNotEmpty() || removedConversations.isNotEmpty()
}

/**
 * The audio index (`audio/audio-index.db`): clip metadata, voices, published transcripts, conversations and the
 * phone's "me" state. PCM stays in `<id>.pcm.enc`. Replaced thousands of separately encrypted item files and an
 * index head rewritten whole on every commit; decrypting them held the index load for ~6 s on a phone with 12k
 * clips (2026-12-14). Never shares a connection or lock with the Vault.
 */
internal interface AudioIndexDb : Closeable {
    fun read(): AudioIndexRows
    fun heads(): List<TranscriptHead>
    fun clips(ids: Collection<String>): Map<String, ClipRow>
    fun transcripts(ids: Collection<String>): Map<String, TranscriptRow>
    fun write(change: AudioIndexChange)
    /** One head entry, or null; cheaper than [read] for the store's own bookkeeping. */
    fun state(key: String): String? = read().state[key]
    /** Row counts by table: clips, speakers, transcripts, conversations, state. */
    fun counts(): Map<String, Int>
    /** Full structural check (`integrity_check`) of a freshly built file before it replaces the old index. */
    fun integrityCheck() {}
    /**
     * Copies the write-ahead log into the file and empties it, so removed rows do not linger there. False when a
     * reader kept it from finishing; [write] then leaves it to the next removal, a segment cut retries.
     */
    fun checkpoint(): Boolean = true
}

internal const val AUDIO_INDEX_DB = "audio-index.db"
internal const val AUDIO_INDEX_MIGRATING = "$AUDIO_INDEX_DB.migrating"

/** A purpose-bound key for the index, so the data key itself never becomes an SQLCipher key (HKDF-SHA256, RFC 5869). */
internal fun audioIndexKey(dataKey: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(ByteArray(32), "HmacSHA256"))
    val prk = mac.doFinal(dataKey)
    try {
        mac.init(SecretKeySpec(prk, "HmacSHA256"))
        mac.update("tacit audio index v1".toByteArray(Charsets.UTF_8))
        mac.update(1)
        return mac.doFinal()
    } finally { prk.fill(0) }
}

private const val SCHEMA_VERSION = 1

/**
 * SQLCipher with a raw 256-bit key (`x'…'`), so opening skips the 256k-round PBKDF2 a passphrase needs.
 * Write-ahead logging lets the first screen read while the worker writes; FULL sync makes each commit durable.
 */
internal class SqlCipherAudioIndex private constructor(val db: SQLiteDatabase) : AudioIndexDb {
    companion object {
        private val connections = HashMap<String, SqlCipherAudioIndex>()

        /**
         * One connection per file in this process, so every store over the same directory (tests open several,
         * the cut reopens one) serializes on it instead of racing for SQLite's file lock.
         */
        @Synchronized fun shared(file: File, key: ByteArray): AudioIndexDb {
            val path = file.canonicalPath
            connections[path]?.takeIf { file.exists() && it.db.isOpen }?.let { return it }
            return open(file, key).also { connections[path] = it }
        }

        /** [rollbackJournal] keeps a database being built in one file, so a rename moves all of it. */
        fun open(file: File, key: ByteArray, rollbackJournal: Boolean = false): SqlCipherAudioIndex {
            System.loadLibrary("sqlcipher")
            val hex = key.joinToString("") { "%02x".format(it) }
            val password = "x'$hex'".toByteArray(Charsets.US_ASCII)
            val db = try {
                SQLiteDatabase.openOrCreateDatabase(file, password, null, DatabaseErrorHandler { _, error -> throw error })
            } finally { password.fill(0) }
            try {
                db.rawQuery("PRAGMA secure_delete=ON", emptyArray<String>()).use { check(it.moveToFirst() && it.getInt(0) == 1) }
                // Before the journal mode, so no commit in this connection ever runs with less: FULL is 2.
                db.execSQL("PRAGMA synchronous=FULL")
                db.rawQuery("PRAGMA synchronous", emptyArray<String>()).use { check(it.moveToFirst() && it.getInt(0) == 2) }
                val mode = if (rollbackJournal) "delete" else "wal"
                db.rawQuery("PRAGMA journal_mode=$mode", emptyArray<String>()).use {
                    check(it.moveToFirst() && it.getString(0).equals(mode, ignoreCase = true))
                }
                migrate(db)
            } catch (error: Throwable) {
                db.close()
                throw error
            }
            return SqlCipherAudioIndex(db)
        }

        private fun migrate(db: SQLiteDatabase) {
            // An exclusive transaction, so a second connection waits and then sees the finished schema.
            db.beginTransaction()
            try {
                val version = db.rawQuery("PRAGMA user_version", emptyArray<String>()).use { it.moveToFirst(); it.getInt(0) }
                check(version <= SCHEMA_VERSION) { "录音索引来自更新的版本" }
                if (version == SCHEMA_VERSION) {
                    db.setTransactionSuccessful()
                    return
                }
                db.execSQL("""CREATE TABLE clips(id TEXT PRIMARY KEY, start_at INTEGER NOT NULL,
                    conversation TEXT NOT NULL, json TEXT NOT NULL)""")
                db.execSQL("CREATE INDEX clips_by_conversation ON clips(conversation)")
                db.execSQL("CREATE INDEX clips_by_start ON clips(start_at)")
                db.execSQL("CREATE TABLE speakers(id TEXT PRIMARY KEY, ord INTEGER NOT NULL, json TEXT NOT NULL)")
                // seq keeps publication order; the narrow covering index serves the first screen without the JSON.
                db.execSQL("""CREATE TABLE transcripts(seq INTEGER PRIMARY KEY, record_id TEXT NOT NULL UNIQUE,
                    clip_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER NOT NULL,
                    json TEXT NOT NULL)""")
                db.execSQL("CREATE INDEX transcripts_heads ON transcripts(conversation_id, start_at, end_at, clip_id, record_id)")
                db.execSQL("CREATE INDEX transcripts_by_clip ON transcripts(clip_id)")
                db.execSQL("CREATE TABLE conversations(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, json TEXT NOT NULL)")
                db.execSQL("CREATE TABLE state(key TEXT PRIMARY KEY, json TEXT NOT NULL)")
                db.execSQL("PRAGMA user_version=$SCHEMA_VERSION")
                db.setTransactionSuccessful()
            } finally { db.endTransaction() }
        }
    }

    override fun read(): AudioIndexRows {
        val clips = ArrayList<ClipRow>()
        db.rawQuery("SELECT id,start_at,conversation,json FROM clips ORDER BY start_at,rowid", emptyArray<String>()).use {
            while (it.moveToNext()) clips += ClipRow(it.getString(0), it.getLong(1), it.getString(2), it.getString(3))
        }
        val speakers = ArrayList<SpeakerRow>()
        db.rawQuery("SELECT id,ord,json FROM speakers ORDER BY ord,id", emptyArray<String>()).use {
            while (it.moveToNext()) speakers += SpeakerRow(it.getString(0), it.getLong(1), it.getString(2))
        }
        val transcripts = ArrayList<TranscriptRow>()
        db.rawQuery("SELECT record_id,clip_id,conversation_id,start_at,end_at,json FROM transcripts ORDER BY seq",
            emptyArray<String>()).use {
            while (it.moveToNext()) transcripts += TranscriptRow(it.getString(0), it.getString(1), it.getString(2),
                it.getLong(3), it.getLong(4), it.getString(5))
        }
        val conversations = ArrayList<ConversationRow>()
        db.rawQuery("SELECT id,json FROM conversations ORDER BY seq", emptyArray<String>()).use {
            while (it.moveToNext()) conversations += ConversationRow(it.getString(0), it.getString(1))
        }
        val state = LinkedHashMap<String, String>()
        db.rawQuery("SELECT key,json FROM state ORDER BY key", emptyArray<String>()).use {
            while (it.moveToNext()) state[it.getString(0)] = it.getString(1)
        }
        return AudioIndexRows(clips, speakers, transcripts, conversations, state)
    }

    override fun heads(): List<TranscriptHead> =
        db.rawQuery("SELECT seq,record_id,clip_id,conversation_id,start_at,end_at FROM transcripts INDEXED BY transcripts_heads",
            emptyArray<String>()).use {
            buildList {
                while (it.moveToNext()) add(TranscriptHead(it.getLong(0), it.getString(1), it.getString(2),
                    it.getString(3), it.getLong(4), it.getLong(5)))
            }
        }.sortedBy { it.seq }

    override fun clips(ids: Collection<String>): Map<String, ClipRow> = buildMap {
        for (id in ids.distinct()) db.rawQuery("SELECT id,start_at,conversation,json FROM clips WHERE id=?", arrayOf(id)).use {
            if (it.moveToFirst()) put(id, ClipRow(it.getString(0), it.getLong(1), it.getString(2), it.getString(3)))
        }
    }

    override fun transcripts(ids: Collection<String>): Map<String, TranscriptRow> = buildMap {
        for (id in ids.distinct()) db.rawQuery(
            "SELECT record_id,clip_id,conversation_id,start_at,end_at,json FROM transcripts WHERE record_id=?", arrayOf(id)).use {
            if (it.moveToFirst()) put(id, TranscriptRow(it.getString(0), it.getString(1), it.getString(2),
                it.getLong(3), it.getLong(4), it.getString(5)))
        }
    }

    override fun write(change: AudioIndexChange) {
        if (change.isEmpty) return
        db.beginTransaction()
        try {
            if (change.clearClips) db.execSQL("DELETE FROM clips")
            if (change.clearSpeakers) db.execSQL("DELETE FROM speakers")
            for (id in change.removedClips) db.execSQL("DELETE FROM clips WHERE id=?", arrayOf(id))
            for (id in change.removedSpeakers) db.execSQL("DELETE FROM speakers WHERE id=?", arrayOf(id))
            for (id in change.removedTranscripts) db.execSQL("DELETE FROM transcripts WHERE record_id=?", arrayOf(id))
            for (id in change.removedConversations) db.execSQL("DELETE FROM conversations WHERE id=?", arrayOf(id))
            for (row in change.clips.values) db.execSQL("""INSERT INTO clips(id,start_at,conversation,json) VALUES(?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET start_at=excluded.start_at,conversation=excluded.conversation,json=excluded.json""",
                arrayOf<Any>(row.id, row.start, row.conversation, row.json))
            for (row in change.speakers.values) db.execSQL("""INSERT INTO speakers(id,ord,json) VALUES(?,?,?)
                ON CONFLICT(id) DO UPDATE SET ord=excluded.ord,json=excluded.json""", arrayOf<Any>(row.id, row.order, row.json))
            for (row in change.transcripts.values) db.execSQL("""INSERT INTO
                transcripts(record_id,clip_id,conversation_id,start_at,end_at,json) VALUES(?,?,?,?,?,?)
                ON CONFLICT(record_id) DO UPDATE SET clip_id=excluded.clip_id,conversation_id=excluded.conversation_id,
                start_at=excluded.start_at,end_at=excluded.end_at,json=excluded.json""",
                arrayOf<Any>(row.recordId, row.clipId, row.conversationId, row.start, row.end, row.json))
            for (row in change.conversations.values) db.execSQL("""INSERT INTO conversations(id,json) VALUES(?,?)
                ON CONFLICT(id) DO UPDATE SET json=excluded.json""", arrayOf<Any>(row.id, row.json))
            for ((key, json) in change.state) {
                if (json == null) db.execSQL("DELETE FROM state WHERE key=?", arrayOf(key))
                else db.execSQL("INSERT OR REPLACE INTO state(key,json) VALUES(?,?)", arrayOf(key, json))
            }
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
        // Removed text and voices must not linger in the log until a later automatic checkpoint.
        if (change.removes && !checkpoint()) Log.w("TacitAudio", "Audio index log not emptied; the next removal retries")
    }

    // Row: busy (1 if blocked), frames in the log, frames copied back. -1/-1 when not in WAL mode.
    override fun checkpoint(): Boolean = db.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", emptyArray<String>()).use {
        it.moveToFirst() && it.getInt(0) == 0 && it.getInt(1) == it.getInt(2)
    }

    override fun state(key: String): String? =
        db.rawQuery("SELECT json FROM state WHERE key=?", arrayOf(key)).use { if (it.moveToFirst()) it.getString(0) else null }

    override fun counts(): Map<String, Int> = listOf("clips", "speakers", "transcripts", "conversations", "state").associateWith { table ->
        db.rawQuery("SELECT count(*) FROM $table", emptyArray<String>()).use { it.moveToFirst(); it.getInt(0) }
    }

    override fun integrityCheck() = db.rawQuery("PRAGMA integrity_check", emptyArray<String>()).use {
        check(it.moveToFirst() && it.getString(0) == "ok") { "录音索引校验失败" }
    }

    override fun close() = db.close()
}
