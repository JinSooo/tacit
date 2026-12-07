package top.jinso.tacit.data

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import net.zetetic.database.sqlcipher.SQLiteDatabase
import top.jinso.tacit.core.*
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.summary.SummaryRules
import top.jinso.tacit.summary.decodeSummaryKnownTerms
import kotlinx.coroutines.flow.MutableStateFlow
import java.io.File
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

class Vault(
    context: Context,
    private val prefs: Preferences,
    private val onTranscriptInvalidated: (String) -> Unit = {},
    private val onSendableChange: () -> Unit = {},
) {
    private val db: SQLiteDatabase
    private var operationTablesReady = false
    private var operationJournal: OperationJournal? = null
    private var clearedUnpairedOperations = false
    private val summaryTerms by lazy {
        SummaryTermsCache(
            active = { syncConnection().liveDestination()?.takeIf { summaryModel()?.optBoolean("enabled") == true } },
            read = ::storedSummaryKnownTerms,
            write = { terms ->
                if (terms.isEmpty()) db.delete("summary_known_terms", null, null)
                else db.execSQL("INSERT OR REPLACE INTO summary_known_terms VALUES(1,?)", arrayOf(JSONArray(terms).toString()))
            },
        )
    }
    @Volatile private var operationDestination: SyncDestination? = null
    val changes = MutableStateFlow(0L)
    /**
     * Sync bookkeeping (cursors, last sync, relay journal) is saved several times per round. Only pages that show
     * the connection listen to this; record pages listen to [changes], which a save bumps only when what they
     * render can differ: a different Mac, removal, or the Mac's audio policy (voiceprint, retention).
     */
    val syncChanges = MutableStateFlow(0L)
    init {
        System.loadLibrary("sqlcipher")
        val file = File(context.noBackupFilesDir, "history.db")
        val key = Keys(context).databaseKey(file.exists())
        try { db = SQLiteDatabase.openOrCreateDatabase(file, key, null, net.zetetic.database.DatabaseErrorHandler { _, error -> throw error }) }
        finally { key.fill(0) }
        db.rawQuery("PRAGMA secure_delete=ON", emptyArray<String>()).use { check(it.moveToFirst() && it.getInt(0)==1) }
        db.rawQuery("PRAGMA journal_mode=DELETE", emptyArray<String>()).use { check(it.moveToFirst() && it.getString(0).equals("delete",ignoreCase=true)) }
        db.execSQL("CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, source TEXT NOT NULL, ref TEXT, title TEXT NOT NULL, body TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER, app TEXT, sensitivity TEXT NOT NULL, corrects TEXT, redactions INTEGER NOT NULL, wire TEXT NOT NULL, UNIQUE(source,ref))")
        db.execSQL("CREATE INDEX IF NOT EXISTS by_time ON records(start DESC)")
        db.execSQL("CREATE INDEX IF NOT EXISTS corrections ON records(corrects)")
        db.execSQL("CREATE TABLE IF NOT EXISTS tombstones(hash TEXT PRIMARY KEY)")
        val hasCaptureScope = db.rawQuery("PRAGMA table_info(records)", emptyArray<String>()).use { cursor ->
            val name = cursor.getColumnIndexOrThrow("name")
            var present = false
            while (cursor.moveToNext()) if (cursor.getString(name) == "capture_scope") present = true
            present
        }
        if (!hasCaptureScope) db.execSQL("ALTER TABLE records ADD COLUMN capture_scope INTEGER NOT NULL DEFAULT 0")
        transaction {
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_connection (slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_pairing_keys (hub TEXT PRIMARY KEY, public TEXT NOT NULL, wrapped TEXT NOT NULL)")
            // Local-only, remote and legacy terminal states have no authenticated destination.
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_records (id TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT)")
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_deletes (id TEXT PRIMARY KEY)")
            db.execSQL("CREATE TABLE IF NOT EXISTS record_deliveries (hub TEXT NOT NULL, id TEXT NOT NULL, device TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, PRIMARY KEY(hub,id))")
            db.execSQL("CREATE INDEX IF NOT EXISTS record_deliveries_by_id ON record_deliveries(id)")
            db.execSQL("CREATE TABLE IF NOT EXISTS summary_deliveries (hub TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(hub,id))")
            db.execSQL("CREATE INDEX IF NOT EXISTS summary_deliveries_by_id ON summary_deliveries(id)")
            // These tables stay local. The old sent column has no destination and is ignored.
            db.execSQL("CREATE TABLE IF NOT EXISTS own_summaries(id TEXT PRIMARY KEY, record_ids TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, points TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0)")
            db.execSQL("CREATE TABLE IF NOT EXISTS mac_summaries(id TEXT PRIMARY KEY, record_ids TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, points TEXT NOT NULL)")
            for (table in listOf("own_summaries", "mac_summaries")) {
                val hasSources = db.rawQuery("SELECT 1 FROM pragma_table_info('$table') WHERE name='point_sources'", emptyArray<String>())
                    .use { it.moveToFirst() }
                if (!hasSources) db.execSQL("ALTER TABLE $table ADD COLUMN point_sources TEXT")
            }
            db.execSQL("CREATE TABLE IF NOT EXISTS summary_exclusions(id TEXT PRIMARY KEY)")
            migrateDeliveryScope()
        }
        // 0.3 的手机端整理已撤下，派生文本不再展示，也不再维护：升级时直接删掉。
        db.execSQL("DROP TABLE IF EXISTS summary_sources")
        db.execSQL("DROP TABLE IF EXISTS conversation_summaries")
        // The model the user filled in for "AI 总结"; its API key stays in this encrypted database.
        db.execSQL("CREATE TABLE IF NOT EXISTS summary_model(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS summary_known_terms(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
        operationDestination = syncConnection().liveDestination()
        withOperationJournal { }
    }

    private fun migrateDeliveryScope() {
        val migrated = db.rawQuery("SELECT 1 FROM pragma_table_info('records') WHERE name='sync_replay'", emptyArray<String>())
            .use { it.moveToFirst() }
        if (migrated) return
        db.execSQL("ALTER TABLE records ADD COLUMN sync_replay INTEGER NOT NULL DEFAULT 0")
        db.execSQL("ALTER TABLE records ADD COLUMN sync_hub TEXT")
        db.execSQL(
            """WITH RECURSIVE local_audio(id) AS (
                 SELECT id FROM records WHERE source=? AND capture_scope>=? AND ref IS NOT NULL AND trim(body)<>'' AND sensitivity<>'private'
                   AND json_extract(wire,'$.device')=? AND json_extract(wire,'$.capture.method')='asr'
                 UNION
                 SELECT r.id FROM records r JOIN local_audio a ON r.corrects=a.id
                   WHERE r.source=? AND json_extract(r.wire,'$.device')=? AND r.sensitivity<>'private'
                     AND NOT EXISTS (SELECT 1 FROM sync_records s WHERE s.id=r.id AND s.state='remote')
               ) UPDATE records SET sync_replay=1 WHERE id IN (SELECT id FROM local_audio)""",
            arrayOf<Any>(Sources.AUDIO, CHAT_AND_MICROPHONE_SCOPE, prefs.device, Sources.CORRECTION, prefs.device),
        )
        val connection = syncConnection()
        connection.liveDestination()?.hub?.let(::bindUnassignedRecords)
        // An old cache or queued summary may have relied on another hub's global receipt.
        db.delete("mac_summaries", null, null)
        val journal = connection?.optJSONObject("relayJournal") ?: return
        for (nonce in journal.keys().asSequence().toList()) {
            val entry = journal.getJSONObject(nonce)
            when (entry.optString("op")) {
                "conversations.put", "conversations" -> journal.remove(nonce)
                "ingest" -> {
                    val target = connection.liveDestination() ?: continue
                    val ids = entry.getJSONArray("ids")
                    for (i in 0 until ids.length()) {
                        val id = ids.getString(i)
                        if (syncState(id) == null && uploadableWire(id) != null) trackRecordAttempt(target, id)
                    }
                }
            }
        }
        writeSyncConnection(connection)
    }

    @Synchronized internal fun summaryModel(): JSONObject? =
        db.rawQuery("SELECT data FROM summary_model WHERE slot=1", emptyArray<String>()).use { if (it.moveToFirst()) JSONObject(it.getString(0)) else null }

    @Synchronized internal fun saveSummaryModel(data: JSONObject?) {
        transaction {
            if (data == null) db.delete("summary_model", null, null)
            else db.execSQL("INSERT OR REPLACE INTO summary_model VALUES(1,?)", arrayOf(data.toString()))
            if (data?.optBoolean("enabled") != true) summaryTerms.clear()
        }
        changes.value++
    }

    private fun storedSummaryKnownTerms(): List<String> =
        db.rawQuery("SELECT data FROM summary_known_terms WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) decodeSummaryKnownTerms(JSONArray(it.getString(0))).orEmpty() else emptyList()
        }

    @Synchronized internal fun summaryKnownTerms() = summaryTerms.terms()

    @Synchronized internal fun summaryKnownTermsHash(destination: SyncDestination) = summaryTerms.requestHash(destination)

    @Synchronized internal fun receiveSummaryKnownTerms(destination: SyncDestination, value: JSONArray?) =
        summaryTerms.receive(destination, value)

    @Synchronized internal fun localSummaryTermTimes(ids: Set<String>): Map<String, Long> {
        if (syncConnection().liveDestination() != null) return emptyMap()
        val excluded = summaryExclusions(ids)
        return buildMap {
            for (id in ids - excluded) {
                if (syncState(id) == "remote" || hasRestrictedSummaryInput(id, null)) continue
                db.rawQuery("SELECT start FROM records WHERE id=? AND source=?", arrayOf(id, Sources.AUDIO)).use {
                    if (it.moveToFirst()) put(id, it.getLong(0))
                }
            }
        }
    }

    @Synchronized internal fun ownSummaries(): List<ConversationSummary> = summaryRows("own_summaries", "")

    @Synchronized internal fun saveOwnSummary(s: ConversationSummary): Boolean {
        if (summaryExclusions(s.recordIds).isNotEmpty() || s.recordIds.any(::isRecordDeleted)) return false
        transaction {
            // A conversation that grew or shrank replaces the summary of its old shape.
            for (id in s.recordIds) deleteOwnSummariesForRecord(id)
            db.delete("summary_deliveries", "id=?", arrayOf(s.id))
            db.execSQL("INSERT OR REPLACE INTO own_summaries(id,record_ids,start,end,title,summary,points,point_sources) VALUES(?,?,?,?,?,?,?,?)",
                arrayOf<Any?>(s.id, JSONArray(s.recordIds).toString(), s.start, s.end, s.title, s.summary,
                    JSONArray(s.points).toString(), s.pointSources?.toSourceJson()?.toString()))
        }
        changes.value++
        if (syncConnection().liveDestination() != null) onSendableChange()
        return true
    }

    @Synchronized internal fun summaryExclusions(ids: Collection<String>): Set<String> =
        if (ids.isEmpty()) emptySet() else db.rawQuery(
            "SELECT e.id FROM json_each(?) i CROSS JOIN summary_exclusions e ON e.id=i.value",
            arrayOf(JSONArray(ids).toString()),
        ).use { c -> buildSet { while (c.moveToNext()) add(c.getString(0)) } }

    /** Keeps these recordings as they are, withdraws summaries that used them, and tells every computer that has them. */
    @Synchronized internal fun excludeFromSummaries(ids: Collection<String>) {
        val connection = syncConnection()
        val destination = connection.liveDestination()
        transaction {
            for (id in ids.toSet() - summaryExclusions(ids)) {
                if (get(id)?.source != Sources.AUDIO) continue
                db.execSQL("UPDATE record_deliveries SET state='sending' WHERE id=? AND state='confirmed'", arrayOf(id))
                // Uploads from before delivery tracking carry no destination. The current pairing gets the mark again.
                if (destination != null && connection?.optBoolean("replayLegacy") == false && syncState(id) == "confirmed") {
                    db.delete("sync_records", "id=?", arrayOf(id))
                    trackRecordAttempt(destination, id)
                }
                db.execSQL("INSERT INTO summary_exclusions VALUES(?)", arrayOf(id))
                deleteSummariesForRecord(id)
            }
        }
        changes.value++
        if (destination != null) onSendableChange()
    }

    /** Own summaries the Mac has not adopted yet, once every record in them has reached the Mac. */
    @Synchronized internal fun unsentSummaries(destination: SyncDestination): List<ConversationSummary> {
        if (!isActive(destination) || summaryModel()?.optBoolean("enabled") != true) return emptyList()
        return summaryRows("own_summaries", "WHERE id NOT IN (SELECT id FROM summary_deliveries WHERE hub=?)", arrayOf(destination.hub))
            .asSequence().filter { s -> s.recordIds.isNotEmpty() && summaryExclusions(s.recordIds).isEmpty() && s.recordIds.all { id ->
                deliveryState(destination, id) == "confirmed" && !hasRestrictedSummaryInput(id, destination.hub)
            } }.take(50).toList()
    }

    // A cached summary can predate a privacy correction or contain wording pulled from another hub.
    // SQLCipher binds rawQuery arguments as strings and rejects null, so the unpaired case gets its own query:
    // with no hub, any record that came from another device counts as restricted.
    private fun hasRestrictedSummaryInput(id: String, hub: String?): Boolean = if (hub == null) db.rawQuery(
        """$RECORD_VERSIONS SELECT 1 FROM tree t JOIN records r USING(id) LEFT JOIN sync_records s USING(id)
             WHERE r.sensitivity='private' OR s.state='remote' LIMIT 1""",
        arrayOf(id),
    ).use { it.moveToFirst() } else db.rawQuery(
        """$RECORD_VERSIONS SELECT 1 FROM tree t JOIN records r USING(id) LEFT JOIN sync_records s USING(id)
             WHERE r.sensitivity='private' OR (s.state='remote' AND r.sync_hub IS NOT ?) LIMIT 1""",
        arrayOf(id, hub),
    ).use { it.moveToFirst() }

    @Synchronized internal fun markSummariesSent(destination: SyncDestination, sent: List<ConversationSummary>, processed: Set<String>) {
        if (!isActive(destination)) return
        transaction {
            for (summary in sent) {
                if (summary.id !in processed || summaryRows("own_summaries", "WHERE id=?", arrayOf(summary.id)).singleOrNull() != summary) continue
                db.execSQL("INSERT OR IGNORE INTO summary_deliveries VALUES(?,?)", arrayOf(destination.hub, summary.id))
            }
        }
    }

    /** What the list and detail show: the phone's own summary first, the Mac's for conversations the phone did not write. */
    @Synchronized internal fun summaries(): List<ConversationSummary> {
        val own = ownSummaries()
        val covered = own.flatMap { it.recordIds }.toSet()
        return own + macSummaries().filter { m -> m.recordIds.none(covered::contains) }
    }

    private fun summaryRows(table: String, where: String, args: Array<String> = emptyArray()): List<ConversationSummary> =
        db.rawQuery("SELECT id,record_ids,start,end,title,summary,points,point_sources FROM $table $where ORDER BY start", args).use { c ->
            buildList {
                while (c.moveToNext()) {
                    val ids = JSONArray(c.getString(1)); val points = JSONArray(c.getString(6))
                    val summary = ConversationSummary(c.getString(0), List(ids.length(), ids::getString), c.getLong(2), c.getLong(3),
                        c.getString(4), c.getString(5), List(points.length(), points::getString),
                        if (c.isNull(7)) null else decodePointSources(JSONArray(c.getString(7)), points.length()))
                    add(summary.withCurrentSources { id -> get(id)?.let { latestCorrection(id) ?: it } })
                }
            }
        }

    /** Replaces every cached summary in [from]..[to] with what the Mac returned for that window. */
    @Synchronized internal fun saveMacSummaries(destination: SyncDestination, from: Long, to: Long, list: JSONArray) {
        if (!isActive(destination)) return
        val rows = (0 until list.length()).map { decodeConversationSummary(list.getJSONObject(it)) }
        transaction {
            db.execSQL("DELETE FROM mac_summaries WHERE end>=? AND start<=?", arrayOf(from, to))
            for (r in rows) {
                if (summaryExclusions(r.recordIds).isNotEmpty() || r.recordIds.any(::isRecordDeleted)) continue
                db.execSQL("INSERT OR REPLACE INTO mac_summaries(id,record_ids,start,end,title,summary,points,point_sources) VALUES(?,?,?,?,?,?,?,?)",
                    arrayOf<Any?>(r.id, JSONArray(r.recordIds).toString(), r.start, r.end, r.title, r.summary,
                        JSONArray(r.points).toString(), r.pointSources?.toSourceJson()?.toString()))
            }
        }
        changes.value++
    }

    @Synchronized internal fun macSummaries(): List<ConversationSummary> = summaryRows("mac_summaries", "")
    /** Same source/ref returns its original ID, so an interrupted audio publish can finish its metadata.
     * Permission and tombstone rejection still return null; duplicates never rewrite the original. */
    fun ingest(draft: Draft): String? = ingest(draft, ZoneOffset.UTC)

    @Synchronized internal fun ingest(draft: Draft, offset: ZoneOffset, localOnlyAudio: Boolean = false): String? {
        // 手机只采集录音；补写和修正是用户或 Mac 写的。其他来源只剩旧版本留下的记录，不再接收新的。
        val manual = draft.source in setOf(Sources.NOTE, Sources.CORRECTION)
        require(!localOnlyAudio || draft.source == Sources.AUDIO)
        if (!manual && (draft.source != Sources.AUDIO || (!localOnlyAudio && !prefs.enabled(draft.source)))) return null
        require(draft.source.matches(Regex("[a-z0-9_]+(\\.[a-z0-9_]+)+")))
        require(draft.body.length <= 200000 && draft.title.isNotBlank())
        require(draft.end == null || draft.end >= draft.start)
        require(draft.method in setOf("ax","ocr","asr","db","file","hook","api","manual"))
        require((draft.source == Sources.CORRECTION) == (draft.corrects != null))
        if (draft.corrects != null) require(get(draft.corrects) != null) { "原记录已删除" }
        val ref = draft.sourceRef?.let { hash(prefs.device + ":" + draft.source + ":" + it) }
        if (ref != null && db.rawQuery("SELECT 1 FROM tombstones WHERE hash=?", arrayOf(hash(draft.source + ":" + ref))).use { it.moveToFirst() }) return null
        val filteredTitle = Secrets.redact(draft.title)
        val titlePoints = filteredTitle.text.replace(Regex("\\s+"), " ").codePoints().limit(200).toArray()
        val title = filteredTitle.copy(text=String(titlePoints,0,titlePoints.size))
        val body = Secrets.redact(draft.body)
        val app = draft.app?.let { Secrets.redact(it) }
        val redactions = title.count + body.count + (app?.count ?: 0)
        val sensitivity = if (draft.private) "private" else if (redactions > 0) "redacted" else "normal"
        val id = Ids.next()
        fun time(value: Long): String = if (offset == ZoneOffset.UTC) iso(value)
            else Instant.ofEpochMilli(value).atOffset(offset).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME)
        val wire = JSONObject().put("schema", 1).put("id", id).put("device", prefs.device).put("source", draft.source)
            .put("title", title.text).put("body", body.text).put("kind", if (draft.end == null) "event" else "span")
            .put("t_start", time(draft.start)).put("sensitivity", sensitivity).put("redactions", redactions)
            .put("capture", JSONObject().put("method", draft.method))
        draft.end?.let { wire.put("t_end", time(it)) }
        app?.let { wire.put("context", JSONObject().put("app", it.text)) }
        ref?.let { wire.put("source_ref", it) }
        draft.corrects?.let { wire.put("corrects", it) }
        val connection = syncConnection()
        val replay = !localOnlyAudio && !draft.private && when (draft.source) {
            Sources.AUDIO -> draft.method == "asr" && ref != null && body.text.isNotBlank()
            Sources.CORRECTION -> db.rawQuery("SELECT sync_replay FROM records WHERE id=?", arrayOf(requireNotNull(draft.corrects)))
                .use { it.moveToFirst() && it.getInt(0) == 1 }
            else -> false
        }
        val values = ContentValues().apply {
            put("id",id); put("source",draft.source); put("ref",ref); put("title",title.text); put("body",body.text)
            put("start",draft.start); put("end",draft.end); put("app",app?.text); put("sensitivity",sensitivity)
            put("corrects",draft.corrects); put("redactions",redactions); put("wire",wire.toString())
            put("capture_scope", CHAT_AND_MICROPHONE_SCOPE)
            put("sync_replay", if (replay) 1 else 0)
            put("sync_hub", connection.liveDestination()?.hub)
        }
        fun insert() = db.insertWithOnConflict("records",null,values,SQLiteDatabase.CONFLICT_IGNORE)
        val row = if (localOnlyAudio) transaction {
            insert().also { if (it != -1L) setSyncState(id, "local") }
        } else insert()
        if (row == -1L) return ref?.let {
            db.rawQuery("SELECT id FROM records WHERE source=? AND ref=?", arrayOf(draft.source,it)).use { c -> if(c.moveToFirst())c.getString(0) else null }
        }
        draft.corrects?.let(onTranscriptInvalidated)
        changes.value++
        val destination = connection.liveDestination()
        if (!localOnlyAudio && draft.source in Sources.UPLOADABLE && destination != null) {
            if (!draft.private) withOperationJournal(destination) {
                if (uploadableWire(id, destination, connection?.optBoolean("replayLegacy") == true) != null) uploadQueued(id)
            }
            onSendableChange()
        }
        return id
    }
    @Synchronized fun list(query: String = "", source: String? = null, limit: Int = 500, from: Long? = null, until: Long? = null): List<HistoryRecord> {
        val where = mutableListOf("1=1"); val args = mutableListOf<String>()
        if(query.isNotBlank()) { where += "(instr(lower(title),lower(?))>0 OR instr(lower(body),lower(?))>0)"; args += query; args += query }
        if(source != null) { where += "source=?"; args += source }
        if(from != null) { where += "start>=?"; args += from.toString() }
        if(until != null) { where += "start<?"; args += until.toString() }
        return db.rawQuery("SELECT id,source,title,body,start,end,app,sensitivity,corrects,redactions FROM records WHERE ${where.joinToString(" AND ")} ORDER BY start DESC,id DESC LIMIT ${limit.coerceAtLeast(1)}",args.toTypedArray()).use { cursor ->
            buildList { while(cursor.moveToNext()) add(cursor.historyRecord()) }
        }
    }
    @Synchronized fun get(id: String): HistoryRecord? = db.rawQuery("SELECT id,source,title,body,start,end,app,sensitivity,corrects,redactions FROM records WHERE id=?", arrayOf(id)).use { c ->
        if(!c.moveToFirst()) null else c.historyRecord()
    }

    /** Phone-recorded audio and its latest visible correction. Reading it never depends on a pairing or audio retention. */
    @Synchronized internal fun localConversationRecords(): List<Pair<HistoryRecord, HistoryRecord?>> {
        val originals = mutableListOf<HistoryRecord>()
        val latest = mutableMapOf<String, HistoryRecord>()
        db.rawQuery(
            """WITH RECURSIVE versions(root, id) AS (
                 SELECT id,id FROM records WHERE source=? AND json_extract(wire,'$.device')=?
                   AND json_extract(wire,'$.capture.method')='asr'
                 UNION ALL SELECT v.root,r.id FROM versions v JOIN records r ON r.corrects=v.id
               )
               SELECT r.id,r.source,r.title,r.body,r.start,r.end,r.app,r.sensitivity,r.corrects,r.redactions,v.root
               FROM versions v JOIN records r ON r.id=v.id ORDER BY r.start DESC,r.id DESC""",
            arrayOf(Sources.AUDIO, prefs.device),
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val root = cursor.getString(10)
                if (cursor.getString(0) == root) originals += cursor.historyRecord()
                else if (root !in latest) latest[root] = cursor.historyRecord()
            }
        }
        return originals.map { it to latest[it.id] }
    }

    private fun Cursor.historyRecord() = HistoryRecord(
        getString(0), getString(1), getString(2), getString(3), getLong(4),
        if (isNull(5)) null else getLong(5), getString(6), getString(7), getString(8), getInt(9),
    )
    @Synchronized fun sources(): List<String> = db.rawQuery("SELECT DISTINCT source FROM records ORDER BY source", emptyArray<String>()).use { c ->
        buildList { while(c.moveToNext()) add(c.getString(0)) }
    }
    @Synchronized fun corrections(id: String): List<HistoryRecord> {
        val ids = mutableListOf(id)
        val result = mutableListOf<HistoryRecord>()
        var i = 0
        while(i < ids.size) {
            db.rawQuery("SELECT id FROM records WHERE corrects=? ORDER BY start,id", arrayOf(ids[i++])).use { c ->
                while(c.moveToNext()) if(c.getString(0) !in ids) { ids += c.getString(0); get(c.getString(0))?.let { result += it } }
            }
        }
        return result
    }
    /** The newest version in a record's correction chain, the one readers show. */
    @Synchronized fun latestCorrection(id: String): HistoryRecord? = corrections(id).maxWithOrNull(compareBy({ it.start }, { it.id }))
    @Synchronized fun count(): Long = db.rawQuery("SELECT count(*) FROM records", emptyArray<String>()).use { it.moveToFirst(); it.getLong(0) }
    @Synchronized fun wire(id: String): String? = db.rawQuery("SELECT wire FROM records WHERE id=?", arrayOf(id)).use { if(it.moveToFirst()) it.getString(0) else null }
    /** Wire payload for sync. Raw local records remain available through list/get/wire. */
    @Synchronized fun uploadableWire(id: String): String? = uploadableWire(id, null, false)

    private fun uploadableWire(id: String, destination: SyncDestination?, replayLegacy: Boolean): String? {
        var current: String? = id
        val seen = mutableSetOf<String>()
        val fromOtherHubs = mutableListOf<String>()
        while (current != null) {
            if (!seen.add(current) || hasTombstone("id:" + current)) return null
            val state = syncState(current)
            if (state == "remote" || state == "local") return null
            val (source, parent, scope) = db.rawQuery(
                "SELECT source,corrects,capture_scope,sync_hub,sync_replay FROM records WHERE id=? AND json_extract(wire,'$.device')=?",
                arrayOf(current, prefs.device),
            ).use { c ->
                if (!c.moveToFirst()) return null
                if (destination != null) {
                    val boundHub = c.getString(3)
                    if (boundHub != destination.hub) {
                        if (c.getInt(4) == 0) return null
                        fromOtherHubs += current
                    }
                    if (state != null && !(replayLegacy && c.getInt(4) == 1)) return null
                }
                Triple(c.getString(0), c.getString(1), c.getInt(2))
            }
            if (source !in Sources.UPLOADABLE) return null
            // 0.3 used the same source IDs for general notifications and imported/meeting audio.
            if ((source == Sources.AUDIO || source == Sources.NOTIFICATION) && scope < CHAT_AND_MICROPHONE_SCOPE) return null
            if ((source == Sources.CORRECTION) != (parent != null)) return null
            if (source == Sources.AUDIO && destination != null) {
                val privateHubs = privateVersionHubs(current)
                if (privateHubs.isNotEmpty()) {
                    if (fromOtherHubs.any { it == id || !hubReceived(destination.hub, it) }) return null
                    // With a private version elsewhere, only send this hub's own edits to parents it has confirmed.
                    if (privateHubs.any { it != destination.hub } && !hubReceivedEditParent(destination.hub, id)) return null
                }
            }
            current = parent
        }
        return wire(id)
    }

    private fun privateVersionHubs(root: String): Set<String?> = db.rawQuery(
        "$RECORD_VERSIONS SELECT DISTINCT sync_hub FROM records JOIN tree USING(id) WHERE sensitivity='private'",
        arrayOf(root),
    ).use { c -> buildSet { while (c.moveToNext()) add(c.getString(0)) } }

    private fun hubReceivedEditParent(hub: String, id: String): Boolean = db.rawQuery(
        """SELECT 1 FROM records edit JOIN record_deliveries parent ON parent.id=edit.corrects AND parent.hub=edit.sync_hub
           WHERE edit.id=? AND edit.sync_hub=? AND parent.state='confirmed'""",
        arrayOf(id, hub),
    ).use { it.moveToFirst() }

    @Synchronized fun delete(id: String): Int = deleteRecords(listOf(id))

    /** Deletes every recording transcript that touches the period, with its corrections. Returns the deleted IDs. */
    @Synchronized internal fun deleteRecordings(from: Long, until: Long): Set<String> {
        val ids = db.rawQuery("SELECT id FROM records WHERE source=? AND start<? AND coalesce(end,start)>CAST(? AS INTEGER)",
            arrayOf(Sources.AUDIO, until.toString(), from.toString())).use { c ->
            buildList { while (c.moveToNext()) add(c.getString(0)) }
        }
        if (ids.isEmpty()) return emptySet()
        val removed = ids.toSet() + ids.flatMap { corrections(it) }.map { it.id }
        deleteRecords(ids)
        return removed
    }

    private fun deleteRecords(ids: List<String>): Int {
        val connection = syncConnection()
        val destination = connection.liveDestination()
        val legacyPairing = connection?.optBoolean("replayLegacy") == false
        val count = transaction { ids.sumOf { deleteTree(it, destination, legacyPairing) } }
        db.execSQL("VACUUM")
        changes.value++
        if (destination != null && count != 0) onSendableChange()
        return count
    }

    private fun deleteTree(id: String, destination: SyncDestination?, legacyPairing: Boolean = false): Int {
        val ids = listOf(id) + corrections(id).map { it.id }
        // Only the current paired device can delete its uploads, including writes that are awaiting a reply.
        if (destination != null) for (target in ids) {
            val delivery = deliveryState(destination, target)
            // The existing pairing can still ask the hub to delete its own IDs from before delivery tracking.
            val mayExistOnLegacyPairing = legacyPairing && delivery == null && syncState(target) != "rejected" && uploadableWire(target) != null
            if (delivery == "sending" || delivery == "confirmed" || mayExistOnLegacyPairing) {
                db.execSQL("INSERT OR IGNORE INTO sync_deletes(id) VALUES(?)", arrayOf(target))
            }
        }
        var count = 0
        for (target in ids) {
            onTranscriptInvalidated(target)
            tombstone("id:" + target)
            db.rawQuery("SELECT source,ref FROM records WHERE id=?", arrayOf(target)).use { c ->
                if (c.moveToFirst() && !c.isNull(1)) tombstone(c.getString(0) + ":" + c.getString(1))
            }
            db.delete("sync_records", "id=?", arrayOf(target))
            db.delete("record_deliveries", "id=?", arrayOf(target))
            db.delete("summary_exclusions", "id=?", arrayOf(target))
            if (destination == null) db.delete("sync_deletes", "id=?", arrayOf(target))
            // A summary of a conversation that lost a record is wrong now; the phone rewrites it from what is left.
            deleteSummariesForRecord(target)
            count += db.delete("records", "id=?", arrayOf(target))
        }
        return count
    }

    private fun deleteOwnSummariesForRecord(id: String) {
        val token = "\"$id\""
        db.execSQL("DELETE FROM summary_deliveries WHERE id IN (SELECT id FROM own_summaries WHERE instr(record_ids,?)>0)", arrayOf(token))
        db.execSQL("DELETE FROM own_summaries WHERE instr(record_ids,?)>0", arrayOf(token))
    }

    private fun deleteSummariesForRecord(id: String) {
        deleteOwnSummariesForRecord(id)
        db.execSQL("DELETE FROM mac_summaries WHERE instr(record_ids,?)>0", arrayOf("\"$id\""))
    }

    internal fun audioSourceRef(clipId: String): String = hash(prefs.device + ":" + Sources.AUDIO + ":audio:" + clipId)

    /** Inspect recording identities without reading their text. */
    @Synchronized internal fun audioRecordRefs(): Map<String, String?> =
        db.rawQuery("SELECT id,ref FROM records WHERE source=?", arrayOf(Sources.AUDIO)).use { c ->
            buildMap { while (c.moveToNext()) put(c.getString(0), c.getString(1)) }
        }

    /** Publication must be present in this phone's encrypted History, independently of the audio ledger. */
    @Synchronized internal fun hasLocalAudioTranscript(clipId: String, recordId: String): Boolean =
        db.rawQuery("SELECT body,wire FROM records WHERE id=? AND source=? AND ref=?",
            arrayOf(recordId, Sources.AUDIO, audioSourceRef(clipId))).use { row ->
            row.moveToFirst() && row.getString(0).isNotBlank() && JSONObject(row.getString(1)).let { wire ->
                wire.optString("device") == prefs.device && wire.optJSONObject("capture")?.optString("method") == "asr"
            }
        }

    @Synchronized internal fun hasPlayableAudioTranscript(clipId: String, recordId: String): Boolean =
        hasLocalAudioTranscript(clipId, recordId) && db.rawQuery(
            "SELECT 1 FROM records WHERE corrects=? LIMIT 1", arrayOf(recordId),
        ).use { !it.moveToFirst() }

    private fun hasTombstone(key: String): Boolean =
        db.rawQuery("SELECT 1 FROM tombstones WHERE hash=?", arrayOf(hash(key))).use { it.moveToFirst() }

    @Synchronized internal fun isRecordDeleted(id: String): Boolean = hasTombstone("id:$id")

    private fun tombstone(key: String) {
        db.execSQL("INSERT OR IGNORE INTO tombstones(hash) VALUES(?)", arrayOf(hash(key)))
    }

    private inline fun <T> transaction(block: () -> T): T {
        db.beginTransaction()
        try {
            val result = block()
            db.setTransactionSuccessful()
            return result
        } finally { db.endTransaction() }
    }

    @Synchronized internal fun syncConnection(): JSONObject? =
        db.rawQuery("SELECT data FROM sync_connection WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) JSONObject(it.getString(0)) else null
        }

    internal fun macAudioPolicy(): JSONObject? = syncConnection()?.optJSONObject("audio")

    @Synchronized internal fun pairingKey(hub: String): Pair<String, String>? =
        db.rawQuery("SELECT public,wrapped FROM sync_pairing_keys WHERE hub=?", arrayOf(hub)).use {
            if (it.moveToFirst()) it.getString(0) to it.getString(1) else null
        }

    @Synchronized internal fun pairSyncConnection(data: JSONObject, replaceContinuityKey: Boolean = false) {
        val before = syncConnection()
        check(before.liveDestination() == null)
        check(data.liveDestination() != null)
        storeSyncConnection(before, data.put("replayLegacy", true), replaceContinuityKey)
    }

    @Synchronized internal fun saveSyncConnection(data: JSONObject?) {
        val before = syncConnection()
        if (data != null && before.liveDestination()?.let { it == data.pairedDestination() } != true) return
        storeSyncConnection(before, data)
    }

    private fun storeSyncConnection(before: JSONObject?, data: JSONObject?, replaceContinuityKey: Boolean = false) {
        val changedDestination = data.resetSummaryPointLimitWhenPairingChanges(before)
        transaction {
            val destination = data.liveDestination()
            if (changedDestination) {
                // Preserve the proof even when upgrading with an older, still-paired connection.
                rememberPairingKey(before)
                if (replaceContinuityKey && destination != null) db.delete("sync_pairing_keys", "hub=?", arrayOf(destination.hub))
                rememberPairingKey(data)
                db.delete("sync_deletes", null, null)
                db.delete("mac_summaries", null, null)
                summaryTerms.clear()
                destination?.let { bindUnassignedRecords(it.hub) }
            }
            writeSyncConnection(data)
        }
        if (changedDestination) {
            operationDestination = data.liveDestination()
            withOperationJournal { }
        }
        syncChanges.value++
        if (syncContentChanged(before, data)) changes.value++
    }

    private fun rememberPairingKey(connection: JSONObject?) {
        val hub = connection.liveDestination()?.hub ?: return
        val public = connection?.optionalString("public") ?: return
        val wrapped = connection.optionalString("private") ?: return
        db.execSQL("INSERT OR IGNORE INTO sync_pairing_keys VALUES(?,?,?)", arrayOf(hub, public, wrapped))
    }

    private fun writeSyncConnection(data: JSONObject?) {
        if (data == null) db.delete("sync_connection", null, null)
        else db.execSQL("INSERT OR REPLACE INTO sync_connection VALUES(1,?)", arrayOf(data.toString()))
    }

    private fun bindUnassignedRecords(hub: String) {
        // New originals use the selected hub. Offline edits follow their parent, including edits of edits.
        // An unknown legacy receipt does not establish a parent destination.
        db.execSQL("""WITH RECURSIVE waiting(id,corrects) AS (
                SELECT id,corrects FROM records WHERE sync_hub IS NULL
                AND NOT EXISTS (SELECT 1 FROM sync_records s WHERE s.id=records.id)
                AND NOT EXISTS (SELECT 1 FROM record_deliveries d WHERE d.id=records.id)
            ), assigned(id,hub) AS (
                SELECT w.id,coalesce(p.sync_hub,?) FROM waiting w LEFT JOIN records p ON p.id=w.corrects
                WHERE w.corrects IS NULL OR p.sync_hub IS NOT NULL
                UNION ALL SELECT w.id,a.hub FROM waiting w JOIN assigned a ON w.corrects=a.id
            ) UPDATE records SET sync_hub=a.hub FROM assigned a WHERE records.id=a.id""", arrayOf(hub))
    }

    @Synchronized internal fun isActive(destination: SyncDestination): Boolean = syncConnection().liveDestination() == destination

    // Capture observations snapshot this without opening the database or waiting on the Vault lock.
    internal fun operationDestination(): SyncDestination? = operationDestination

    /** Diagnostic storage is best effort and stays outside business transactions. */
    @Synchronized internal fun <T> withOperationJournal(
        destination: SyncDestination? = null, block: OperationJournal.() -> T,
    ): T? {
        return try {
            val active = syncConnection().liveDestination()
            if (destination != null && active != destination) return null
            if (!operationTablesReady) {
                db.execSQL("CREATE TABLE IF NOT EXISTS operation_journal(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
                db.execSQL("CREATE TABLE IF NOT EXISTS operation_traces(key TEXT PRIMARY KEY, data TEXT NOT NULL)")
                db.execSQL("CREATE TABLE IF NOT EXISTS operation_events(trace TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(trace,seq))")
                operationTablesReady = true
            }
            if (active == null) {
                if (!clearedUnpairedOperations) clearOperationJournal()
                clearedUnpairedOperations = true
                return null
            }
            clearedUnpairedOperations = false
            val journal = operationJournal(active)
            journal.advance(System.currentTimeMillis())
            val result = journal.block()
            if (journal.changed) persistOperations(journal)
            result
        } catch (_: Exception) {
            // A failed write leaves the database as the source of truth on the next call.
            operationJournal = null
            null
        }
    }

    private fun clearOperationJournal() {
        operationJournal = null
        transaction {
            db.delete("operation_events", null, null)
            db.delete("operation_traces", null, null)
            db.delete("operation_journal", null, null)
        }
    }

    private fun operationJournal(destination: SyncDestination): OperationJournal {
        val scope = operationScope(destination)
        operationJournal?.let { if (it.scope == scope) return it }
        val meta = db.rawQuery("SELECT data FROM operation_journal WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) JSONObject(it.getString(0)) else null
        }
        val state = if (meta?.optString("scope") == scope) {
            val traces = JSONObject()
            db.rawQuery("SELECT key,data FROM operation_traces", emptyArray<String>()).use { rows ->
                while (rows.moveToNext()) traces.put(rows.getString(0), JSONObject(rows.getString(1)))
            }
            val events = JSONArray()
            db.rawQuery("SELECT data FROM operation_events ORDER BY rowid", emptyArray<String>()).use { rows ->
                while (rows.moveToNext()) events.put(JSONObject(rows.getString(0)))
            }
            meta.put("traces", traces).put("events", events)
        } else {
            if (meta != null) clearOperationJournal()
            null
        }
        return OperationJournal(state, scope, System.currentTimeMillis()).also { operationJournal = it }
    }

    private fun persistOperations(journal: OperationJournal) {
        transaction {
            for ((key, value) in journal.traceUpdates) {
                if (value == null) db.delete("operation_traces", "key=?", arrayOf(key))
                else db.execSQL("INSERT OR REPLACE INTO operation_traces VALUES(?,?)", arrayOf(key, value.toString()))
            }
            for ((key, value) in journal.eventUpdates) {
                if (value == null) db.delete("operation_events", "trace=? AND seq=?", arrayOf(key.trace, key.seq.toString()))
                else db.execSQL("INSERT INTO operation_events VALUES(?,?,?)", arrayOf<Any>(key.trace, key.seq, value.toString()))
            }
            if (journal.metadataChanged) db.execSQL("INSERT OR REPLACE INTO operation_journal VALUES(1,?)",
                arrayOf(journal.metadata().toString()))
        }
        journal.markStored()
    }

    private fun syncState(id: String): String? =
        db.rawQuery("SELECT state FROM sync_records WHERE id=?", arrayOf(id)).use {
            if (it.moveToFirst()) it.getString(0) else null
        }

    private fun pendingIds(destination: SyncDestination, replayLegacy: Boolean, limit: Int, excluded: Set<String> = emptySet()): List<String> {
        val sources = Sources.UPLOADABLE
        val placeholders = sources.joinToString(",") { "?" }
        return db.rawQuery(
            """SELECT r.id FROM records r LEFT JOIN sync_records s ON s.id=r.id
               LEFT JOIN record_deliveries d ON d.id=r.id AND d.hub=?
               WHERE (s.id IS NULL OR (?='1' AND r.sync_replay=1 AND s.state IN ('confirmed','rejected')))
               AND (r.sync_replay=1 OR r.sync_hub IS NULL OR r.sync_hub=?) AND (d.id IS NULL OR d.state='sending')
               AND r.source IN ($placeholders) AND r.id NOT IN (SELECT value FROM json_each(?))
               ORDER BY r.rowid LIMIT ?""",
            (listOf(destination.hub, if (replayLegacy) "1" else "0", destination.hub) + sources +
                JSONArray(excluded).toString() + limit.toString()).toTypedArray(),
        ).use { c -> buildList { while (c.moveToNext()) add(c.getString(0)) } }
    }

    @Synchronized internal fun buildUploadBatch(
        destination: SyncDestination, excluded: Set<String>, bodyBudget: Int, encode: (String) -> JSONObject,
    ): List<Pair<String, JSONObject>> {
        val connection = syncConnection() ?: return emptyList()
        if (connection.liveDestination() != destination) return emptyList()
        val batch = prepareUploadBatch(destination, connection.optBoolean("replayLegacy"), excluded, bodyBudget, encode)
        transaction { batch.forEach { trackRecordAttempt(destination, it.first) } }
        return batch
    }

    private fun prepareUploadBatch(
        destination: SyncDestination, replayLegacy: Boolean, excluded: Set<String>, bodyBudget: Int, encode: (String) -> JSONObject,
    ): List<Pair<String, JSONObject>> = buildList {
        var bytes = 0
        val skipped = excluded.toMutableSet()
        while (size < 200) {
            val candidates = pendingIds(destination, replayLegacy, 200, skipped)
            if (candidates.isEmpty()) break
            for (id in candidates) {
                skipped += id
                val wire = uploadableWire(id, destination, replayLegacy)
                if (wire == null) {
                    if (uploadableWire(id) == null) setSyncState(id, "local")
                    continue
                }
                val copy = encode(wire)
                if (carriesSummaryExclusion(id)) copy.put("distill_excluded", true)
                val length = copy.toString().toByteArray().size + 1
                if (length > bodyBudget) {
                    setDeliveryState(destination, id, "rejected", RECORD_TOO_LARGE)
                    continue
                }
                if (bytes + length > bodyBudget) return@buildList
                add(id to copy)
                bytes += length
                if (size == 200) return@buildList
            }
        }
    }

    @Synchronized internal fun carriesSummaryExclusion(id: String): Boolean = db.rawQuery(
        """WITH RECURSIVE ancestors(id,corrects,source) AS (
             SELECT id,corrects,source FROM records WHERE id=?
             UNION SELECT r.id,r.corrects,r.source FROM records r JOIN ancestors a ON a.corrects=r.id
           ) SELECT 1 FROM ancestors a JOIN summary_exclusions e USING(id)
           WHERE a.source=? AND a.corrects IS NULL""",
        arrayOf(id, Sources.AUDIO),
    ).use { it.moveToFirst() }

    private fun setSyncState(id: String, state: String, reason: String? = null) {
        db.execSQL("INSERT OR REPLACE INTO sync_records VALUES(?,?,?)", arrayOf(id, state, reason))
    }

    private fun deliveryState(destination: SyncDestination, id: String): String? = db.rawQuery(
        "SELECT state FROM record_deliveries WHERE hub=? AND device=? AND id=?", arrayOf(destination.hub, destination.device, id),
    ).use { if (it.moveToFirst()) it.getString(0) else null }

    // A receipt proves the computer has a copy. The hub separately authorizes edits under the current device ID.
    private fun hubReceived(hub: String, id: String): Boolean = db.rawQuery(
        "SELECT 1 FROM record_deliveries WHERE hub=? AND id=? AND state='confirmed'", arrayOf(hub, id),
    ).use { it.moveToFirst() }

    private fun trackRecordAttempt(destination: SyncDestination, id: String) {
        db.execSQL(
            """INSERT INTO record_deliveries VALUES(?,?,?,'sending',NULL)
               ON CONFLICT(hub,id) DO UPDATE SET device=excluded.device
               WHERE state='sending' AND device<>excluded.device""",
            arrayOf(destination.hub, id, destination.device),
        )
    }

    private fun setDeliveryState(destination: SyncDestination, id: String, state: String, reason: String? = null) {
        db.execSQL("INSERT OR REPLACE INTO record_deliveries VALUES(?,?,?,?,?)", arrayOf(destination.hub, id, destination.device, state, reason))
    }

    @Synchronized internal fun applyReceipt(destination: SyncDestination, ids: List<String>, rejected: Map<Int, String>, deferred: Set<String> = emptySet()) {
        if (!isActive(destination)) return
        transaction {
            ids.forEachIndexed { position, id ->
                if (id !in deferred && deliveryState(destination, id) == "sending") {
                    val reason = rejected[position]
                    setDeliveryState(destination, id, if (reason == null) "confirmed" else "rejected", reason)
                    if (reason == null) db.execSQL("UPDATE records SET sync_hub=? WHERE id=? AND sync_hub IS NULL",
                        arrayOf(destination.hub, id))
                }
            }
        }
        changes.value++
    }

    @Synchronized internal fun pendingDeletes(destination: SyncDestination, excluded: Set<String> = emptySet()): List<String> =
        if (!isActive(destination)) emptyList() else db.rawQuery("SELECT id FROM sync_deletes WHERE id NOT IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 100",
            arrayOf(JSONArray(excluded).toString())).use { c ->
            buildList { while (c.moveToNext()) add(c.getString(0)) }
        }

    @Synchronized internal fun confirmDeletes(destination: SyncDestination, ids: List<String>) {
        if (!isActive(destination)) return
        transaction { ids.forEach { db.delete("sync_deletes", "id=?", arrayOf(it)) } }
    }

    @Synchronized internal fun pendingCount(): Int {
        val connection = syncConnection() ?: return 0
        val destination = connection.liveDestination() ?: return 0
        val replayLegacy = connection.optBoolean("replayLegacy")
        return pendingIds(destination, replayLegacy, -1).count { uploadableWire(it, destination, replayLegacy) != null }
    }

    @Synchronized internal fun canRetryUpload(destination: SyncDestination, id: String): Boolean {
        val connection = syncConnection() ?: return false
        return connection.liveDestination() == destination && deliveryState(destination, id) == "sending" &&
            uploadableWire(id, destination, connection.optBoolean("replayLegacy")) != null
    }

    @Synchronized internal fun rejectedReasons(includeReasons: Boolean): Map<String, Int> {
        val hub = syncConnection().liveDestination()?.hub ?: return emptyMap()
        return db.rawQuery(
            if (includeReasons) "SELECT reason,count(*) FROM record_deliveries WHERE hub=? AND state='rejected' GROUP BY reason ORDER BY count(*) DESC"
            else "SELECT '',count(*) FROM record_deliveries WHERE hub=? AND state='rejected'",
            arrayOf(hub),
        ).use { c -> buildMap { while (c.moveToNext()) put(c.getString(0), c.getInt(1)) } }
    }

    @Synchronized internal fun applyChanges(destination: SyncDestination, page: List<RecordChange>) {
        if (!isActive(destination)) return
        transaction {
            for (change in page) when (change) {
                is RecordChange.Delete -> {
                    if (change.source != null && change.ref != null) tombstone(change.source + ":" + change.ref)
                    deleteTree(change.id, null)
                }
                is RecordChange.Correction -> insertRemoteCorrection(destination, change.record)
                is RecordChange.SummaryExclusion -> {
                    if (!hasTombstone("id:${change.id}")) {
                        // Other hubs already holding this recording still need to learn about a new exclusion.
                        db.execSQL("""UPDATE record_deliveries SET state='sending' WHERE id=? AND hub<>? AND state='confirmed'
                            AND NOT EXISTS (SELECT 1 FROM summary_exclusions e WHERE e.id=record_deliveries.id)""",
                            arrayOf(change.id, destination.hub))
                        db.execSQL("INSERT OR IGNORE INTO summary_exclusions VALUES(?)", arrayOf(change.id))
                        deleteSummariesForRecord(change.id)
                    }
                }
            }
        }
        if (page.isNotEmpty()) changes.value++
    }

    private fun insertRemoteCorrection(destination: SyncDestination, record: JSONObject) {
        val id = record.getString("id")
        val parent = record.getString("corrects")
        if (wire(id) != null || hasTombstone("id:" + id) || hasTombstone("id:" + parent)) return
        check(record.getString("source") == Sources.CORRECTION)
        val ref = record.optionalString("source_ref")
        if (ref != null && hasTombstone(Sources.CORRECTION + ":" + ref)) return
        val values = ContentValues().apply {
            put("id", id)
            put("source", Sources.CORRECTION)
            put("ref", ref)
            put("title", record.getString("title"))
            put("body", record.getString("body"))
            put("start", OffsetDateTime.parse(record.getString("t_start")).toInstant().toEpochMilli())
            put("end", record.optionalString("t_end")?.let { OffsetDateTime.parse(it).toInstant().toEpochMilli() })
            put("app", record.optJSONObject("context")?.optionalString("app"))
            put("sensitivity", record.getString("sensitivity"))
            put("corrects", parent)
            put("redactions", record.optInt("redactions"))
            put("wire", record.toString())
            put("sync_hub", destination.hub)
        }
        db.insertOrThrow("records", null, values)
        onTranscriptInvalidated(parent)
        setSyncState(id, "remote")
    }

    @Synchronized fun close() { db.close() }
    private companion object {
        const val CHAT_AND_MICROPHONE_SCOPE = 1
        const val RECORD_VERSIONS = """WITH RECURSIVE tree(id) AS (
            SELECT id FROM records WHERE id=?
            UNION SELECT r.id FROM records r JOIN tree t ON r.corrects=t.id
        )"""
    }

    private fun hash(text: String): String = MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
}

/** Record mutations stored together as one incoming page. */
internal sealed interface RecordChange {
    data class Delete(val id: String, val source: String?, val ref: String?) : RecordChange
    data class Correction(val record: JSONObject) : RecordChange
    data class SummaryExclusion(val id: String) : RecordChange
}

internal const val RECORD_TOO_LARGE = "record_too_large"

/** Delivery history belongs to the hub. Only its currently paired device may send or apply replies. */
internal data class SyncDestination(val hub: String, val device: String)

internal fun JSONObject?.liveDestination(): SyncDestination? {
    if (this == null || optBoolean("removed")) return null
    return pairedDestination()
}

private fun JSONObject.pairedDestination(): SyncDestination? {
    return SyncDestination(optionalString("hub") ?: return null, optionalString("device") ?: return null)
}

private const val SUMMARY_MAX_POINTS_FIELD = "summary_max_points"

internal fun JSONObject?.resetSummaryPointLimitWhenPairingChanges(previous: JSONObject?): Boolean {
    if (liveDestination() == previous.liveDestination()) return false
    this?.remove(SUMMARY_MAX_POINTS_FIELD)
    return true
}

internal fun JSONObject.learnSummaryPointLimit(reply: JSONObject): Boolean {
    if (liveDestination() == null) return false
    if (!reply.has(SUMMARY_MAX_POINTS_FIELD)) return remove(SUMMARY_MAX_POINTS_FIELD) != null
    val limit = when (val value = reply.opt(SUMMARY_MAX_POINTS_FIELD)) {
        is Int -> value.toLong()
        is Long -> value
        else -> return false
    }
    if (limit <= 0 || limit == optLong(SUMMARY_MAX_POINTS_FIELD)) return false
    put(SUMMARY_MAX_POINTS_FIELD, limit)
    return true
}

internal fun JSONObject.summaryUploadPointLimit(): Int =
    optLong(SUMMARY_MAX_POINTS_FIELD, 5).coerceAtMost(SummaryRules.MAX_POINTS.toLong()).toInt()

/** A conversation summary of this phone's records, written by the phone itself or by the Mac. */
internal data class ConversationSummary(val id: String, val recordIds: List<String>, val start: Long, val end: Long,
    val title: String, val summary: String, val points: List<String>, val pointSources: List<List<ConversationPointSource>>? = null) {
    fun uploadJson(pointLimit: Int = points.size): JSONObject = JSONObject().put("id", id).put("record_ids", JSONArray(recordIds))
        .put("title", title).put("summary", summary).put("points", JSONArray(points.take(pointLimit))).apply {
            pointSources?.let { put("point_sources", it.take(pointLimit).toSourceJson()) }
        }

    fun withCurrentSources(version: (String) -> HistoryRecord?): ConversationSummary {
        val sources = pointSources ?: return this
        val members = recordIds.toSet()
        val versions = mutableMapOf<String, Pair<String, List<String>>?>()
        return copy(pointSources = sources.map { list ->
            list.filter { source ->
                if (source.recordId !in members) return@filter false
                val current = versions.getOrPut(source.recordId) { version(source.recordId)?.let { it.id to it.body.split('\n') } }
                    ?: return@filter false
                current.first == source.revisionId && current.second.getOrNull(source.lineIndex)?.isNotBlank() == true
            }
        })
    }
}

internal data class ConversationPointSource(val recordId: String, val revisionId: String, val lineIndex: Int)

private fun List<List<ConversationPointSource>>.toSourceJson() = JSONArray(map { point ->
    JSONArray(point.map { source -> JSONObject().put("record_id", source.recordId)
        .put("revision_id", source.revisionId).put("line_index", source.lineIndex) })
})

internal fun decodeConversationSummary(json: JSONObject): ConversationSummary {
    val ids = json.getJSONArray("record_ids")
    val points = json.getJSONArray("points")
    return ConversationSummary(json.getString("id"), List(ids.length(), ids::getString),
        json.getLong("start_ms"), json.getLong("end_ms"), json.getString("title"), json.getString("summary"),
        List(points.length(), points::getString), decodePointSources(json.optJSONArray("point_sources"), points.length()))
}

private fun decodePointSources(array: JSONArray?, points: Int): List<List<ConversationPointSource>>? {
    if (array == null || array.length() != points) return null
    return List(points) { index ->
        val entries = array.optJSONArray(index) ?: return@List emptyList()
        (0 until entries.length()).mapNotNull { i ->
            val entry = entries.optJSONObject(i) ?: return@mapNotNull null
            val recordId = entry.opt("record_id") as? String ?: return@mapNotNull null
            val revisionId = entry.opt("revision_id") as? String ?: return@mapNotNull null
            val lineIndex = (entry.opt("line_index") as? Number)?.toDouble() ?: return@mapNotNull null
            val line = lineIndex.toInt()
            if (line < 0 || line.toDouble() != lineIndex) return@mapNotNull null
            ConversationPointSource(recordId, revisionId, line)
        }.distinct().take(SummaryRules.MAX_POINT_SOURCES)
    }
}

/** Whether a sync-connection save changes anything record pages show; see [Vault.syncChanges]. */
internal fun syncContentChanged(before: JSONObject?, after: JSONObject?): Boolean =
    (before == null) != (after == null) || before.liveDestination() != after.liveDestination() ||
        before?.optString("device") != after?.optString("device") ||
        before?.optBoolean("removed") != after?.optBoolean("removed") ||
        before?.optJSONObject("audio")?.toString() != after?.optJSONObject("audio")?.toString()
