package top.jinso.tacit.data

import top.jinso.tacit.summary.NameSpelling
import top.jinso.tacit.summary.decodeNameSpellings
import top.jinso.tacit.summary.toSpellingJson

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import net.zetetic.database.sqlcipher.SQLiteDatabase
import top.jinso.tacit.backup.ArchiveAudit
import top.jinso.tacit.backup.ArchiveGrant
import top.jinso.tacit.backup.ArchiveSelection
import top.jinso.tacit.backup.archiveAllowsHistory
import top.jinso.tacit.backup.ArchiveState
import top.jinso.tacit.backup.DriveArchivePlan
import top.jinso.tacit.backup.DrivePlan
import top.jinso.tacit.backup.DriveState
import top.jinso.tacit.backup.PhoneIndexJournal
import top.jinso.tacit.backup.PhoneLineCatalog
import top.jinso.tacit.backup.SealedPhoneLines
import top.jinso.tacit.audio.SegmentGate
import top.jinso.tacit.audio.SegmentCleanupFence
import top.jinso.tacit.audio.SegmentDeleteJournal
import top.jinso.tacit.audio.SegmentDeletePlan
import top.jinso.tacit.audio.SegmentPhase
import top.jinso.tacit.audio.publishedUtteranceText
import top.jinso.tacit.audio.AudioPoll
import top.jinso.tacit.audio.AudioPurge
import top.jinso.tacit.audio.AudioRecordDeletion
import top.jinso.tacit.audio.PENDING_AUDIO_SEED
import top.jinso.tacit.audio.PHONE_RELISTEN_ENABLED
import top.jinso.tacit.audio.PreparedVoice
import top.jinso.tacit.audio.VoiceEntry
import top.jinso.tacit.audio.RelistenBatch
import top.jinso.tacit.audio.TranscriptionSettings
import top.jinso.tacit.core.*
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.summary.SummaryRules
import top.jinso.tacit.summary.SummaryRecording
import top.jinso.tacit.summary.SummaryGroup
import top.jinso.tacit.summary.groupConversations
import top.jinso.tacit.summary.decodeSummaryKnownTerms
import top.jinso.tacit.wechat.WeChatBatch
import top.jinso.tacit.wechat.WeChatMemory
import top.jinso.tacit.wechat.WeChatOwnerChoice
import top.jinso.tacit.wechat.weChatTitleForStorage
import kotlinx.coroutines.flow.MutableStateFlow
import java.io.File
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

class Vault internal constructor(
    context: Context,
    private val prefs: Preferences,
    private val onTranscriptInvalidated: (String) -> Unit = {},
    private val onSendableChange: () -> Unit = {},
    private val onBackupDeletion: () -> Unit = {},
    private val onArchiveInvalidated: (retry: Boolean) -> Unit = {},
) {
    private val storage: SQLiteDatabase
    private val db: SQLiteDatabase get() {
        check(!segmentBlocked || segmentWriter === Thread.currentThread()) { "Audio replacement pending" }
        return storage
    }
    internal val segmentJournal: SegmentDeleteJournal
    private val audioGate = SegmentGate.forDirectory(File(context.noBackupFilesDir, "audio"))
    @Volatile private var segmentBlocked = false
    private var segmentWriter: Thread? = null
    private var fencedRecords = emptySet<String>()
    private var cleanupFence: SegmentCleanupFence? = null
    internal val segmentFences = MutableStateFlow(emptySet<String>())

    // The Vault uses one connection (DELETE journal mode). Shadow reads, including recursive
    // queries and joins, while the replacement writer alone works against the complete table.
    private fun restoreFence() {
        segmentBlocked = true
        val plan = segmentJournal.status()?.let { segmentJournal.plan(it.opId) }
        cleanupFence = plan?.let { segmentJournal.cleanupFence(it, ::audioSourceRef) }
        fencedRecords = cleanupFence?.recordIds.orEmpty()
        if (plan != null) {
            val ids = fencedRecords.joinToString(",") { "'$it'" } // validated ULIDs
            storage.execSQL("""CREATE TEMP VIEW records AS WITH RECURSIVE hidden(id) AS (
                SELECT id FROM main.records WHERE id IN ($ids)
                UNION SELECT r.id FROM main.records r JOIN hidden h ON h.id=r.corrects
            ) SELECT rowid AS rowid,* FROM main.records WHERE id NOT IN ($ids) AND id NOT IN (SELECT id FROM hidden)""")
            audioGate.fence(plan.blocks.map { it.id }.toSet())
            exportRevision++
        }
        segmentFences.value = fencedRecords
        segmentBlocked = false
    }

    @Synchronized internal fun <T> segmentWrite(action: () -> T): T {
        check(segmentWriter == null)
        storage.execSQL("DROP VIEW IF EXISTS temp.records")
        segmentWriter = Thread.currentThread()
        try { return action() } finally {
            segmentWriter = null
            restoreFence()
        }
    }

    private fun accessible(id: String): String {
        check(segmentWriter === Thread.currentThread() || id !in fencedRecords) { "Audio replacement pending" }
        return id
    }

    internal fun validateSegment(plan: SegmentDeletePlan, oldHead: JSONObject) {
        check(Thread.holdsLock(this))
        val ids = plan.roots.mapTo(mutableSetOf()) { it.id }
        requireLocalActivityRecords(ids)
        // A rejected line is a local draft, never a version to split. Only withdraw it on commit.
        check((deletionTargets(ids).values.flatten().toSet() - ids).all {
            hasRejectedLineBase(it)
        })
        db.rawQuery("SELECT 1 FROM sync_deletes WHERE id IN (SELECT value FROM json_each(?))",
            arrayOf(JSONArray(ids).toString())).use { check(!it.moveToFirst()) }
        val transcripts = oldHead.getJSONArray("transcripts")
        for (root in plan.roots) {
            check(hasLocalAudioTranscript(root.clip, root.id))
            val text = checkNotNull(get(root.id)).body.split('\n')
            val saved = (0 until transcripts.length()).map(transcripts::getJSONObject)
                .single { it.getString("recordId") == root.id }.getJSONArray("utterances")
            val published = (0 until saved.length()).mapNotNull { publishedUtteranceText(saved.getJSONObject(it)) }
            check(text.map { it.substringAfter('：', "") } == published)
            for (fragment in root.fragments) {
                val body = fragment.lines.joinToString("\n") { text[it] }
                check(Secrets.redact(body).text == body)
                check(get(fragment.id) == null && !isRecordDeleted(fragment.id) &&
                    !hasTombstone("${Sources.AUDIO}:${fragment.ref}"))
                db.rawQuery("SELECT 1 FROM records WHERE source=? AND ref=?", arrayOf(Sources.AUDIO, fragment.ref))
                    .use { check(!it.moveToFirst()) }
            }
        }
        exportRevision++
    }

    /** Called under the audio and Vault locks. The durable phase and every record change commit together. */
    internal fun switchSegment(plan: SegmentDeletePlan, head: JSONObject) {
        check(Thread.holdsLock(this))
        transaction {
            val roots = plan.roots.map { it.id }
            val exclusions = summaryExclusions(roots)
            val old = roots.associateWith { checkNotNull(wire(it)).let(::JSONObject) }
            val transcripts = head.getJSONArray("transcripts")
            for (id in roots) {
                val scope = participantScope(id)
                for (participant in conversationAliases.forScope(scope).keys) conversationAliases.remove(scope, participant)
            }
            val expected = deletionTargets(roots).values.flatten().toSet()
            check((expected - roots.toSet()).all { hasRejectedLineBase(it) })
            check(deleteTrees(roots, null, false).second == expected)
            for (root in plan.roots) for (fragment in root.fragments) {
                val source = old.getValue(root.id)
                val lines = source.getString("body").split('\n')
                val body = fragment.lines.joinToString("\n") { lines[it] }
                check(Secrets.redact(body).text == body)
                val row = (0 until transcripts.length()).map(transcripts::getJSONObject)
                    .single { it.getString("recordId") == fragment.id }
                val offset = OffsetDateTime.parse(source.getString("t_start")).offset
                fun time(name: String) = Instant.ofEpochMilli(row.getLong(name)).atOffset(offset)
                    .format(DateTimeFormatter.ISO_OFFSET_DATE_TIME)
                val wire = JSONObject(source, arrayOf("schema", "device", "source", "sensitivity"))
                    .put("id", fragment.id).put("source_ref", fragment.ref).put("kind", "span")
                    .put("title", "录音").put("body", body).put("t_start", time("start")).put("t_end", time("end"))
                    .put("capture", JSONObject().put("method", "asr"))
                source.optJSONObject("context")?.optJSONObject("extra")?.optString("conversation_scene_id")
                    ?.takeIf { it.isNotEmpty() }?.let {
                        wire.put("context", JSONObject().put("extra", JSONObject().put("conversation_scene_id", it)))
                    }
                // The receipt belongs to the original hub even if recovery runs after a pairing change.
                // Keep this proof separate from an upload receipt: it authorizes deletion only.
                check(insertLocalRecord(wire, localOnlyAudio = true, cutHub = plan.hub) == fragment.id)
                db.execSQL("INSERT INTO segment_cut_refs VALUES(?,?)", arrayOf(fragment.id, root.clip))
                if (root.id in exclusions) db.execSQL("INSERT INTO summary_exclusions VALUES(?)", arrayOf(fragment.id))
            }
            segmentJournal.advance(plan.opId, SegmentPhase.SWITCHED)
        }
        segmentWithdrawals.value = segmentWithdrawals.value + plan.roots.map { it.id }
        changes.value++
    }

    internal fun verifySegment(plan: SegmentDeletePlan) {
        check(Thread.holdsLock(this))
        for (root in plan.roots) {
            check(isRecordDeleted(root.id) && get(root.id) == null)
            for (fragment in root.fragments) check(hasLocalAudioTranscript(root.clip, fragment.id))
        }
    }

    private val localActivities by lazy { LocalActivityDescriptions(db) }
    private val conversationAliases by lazy { ConversationAliases(db) }
    private val rememberedVoices by lazy { RememberedVoices(db) }
    private val recentOperations by lazy { RecentOperationStore(db) }
    // The rejected draft is durable in records. The receipt only bridges the gap until
    // the authenticated edit pull supplies the full body used by a subsequent save.
    private val lineConflictHeads = mutableMapOf<String, TranscriptLineConflict>()
    private var operationTablesReady = false
    private var operationJournal: OperationJournal? = null
    private var clearedUnpairedOperations = false
    private var exportRevision = 0L
    private var backupConfigured = false
    internal val backupChanges = MutableStateFlow(0L)
    internal val driveChanges = MutableStateFlow(0L)
    internal val archiveChanges = MutableStateFlow(0L)
    private val archives: DriveArchiveStore
    private var archiveConfigured = false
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
    internal val segmentWithdrawals = MutableStateFlow(emptySet<String>())
    val changes = MutableStateFlow(0L)
    /**
     * Sync bookkeeping (cursors, last sync, relay journal) is saved several times per round. Only pages that show
     * the connection listen to this; record pages listen to [changes], which a save bumps only when what they
     * render can differ: a different Mac or removal. Audio changes come from the audio controller itself.
     */
    val syncChanges = MutableStateFlow(0L)
    init {
        System.loadLibrary("sqlcipher")
        val file = File(context.noBackupFilesDir, "history.db")
        val key = Keys(context).databaseKey(file.exists())
        try { storage = SQLiteDatabase.openOrCreateDatabase(file, key, null, net.zetetic.database.DatabaseErrorHandler { _, error -> throw error }) }
        finally { key.fill(0) }
        db.rawQuery("PRAGMA secure_delete=ON", emptyArray<String>()).use { check(it.moveToFirst() && it.getInt(0)==1) }
        db.rawQuery("PRAGMA journal_mode=DELETE", emptyArray<String>()).use { check(it.moveToFirst() && it.getString(0).equals("delete",ignoreCase=true)) }
        // Persist the journal unlink too, or a power loss can resurrect it and undo the last commit.
        db.execSQL("PRAGMA synchronous=EXTRA")
        db.rawQuery("PRAGMA synchronous", emptyArray<String>()).use { check(it.moveToFirst() && it.getInt(0) == 3) }
        db.execSQL("CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, source TEXT NOT NULL, ref TEXT, title TEXT NOT NULL, body TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER, app TEXT, sensitivity TEXT NOT NULL, corrects TEXT, redactions INTEGER NOT NULL, wire TEXT NOT NULL, UNIQUE(source,ref))")
        db.execSQL("CREATE INDEX IF NOT EXISTS by_time ON records(start DESC)")
        db.execSQL("CREATE INDEX IF NOT EXISTS audio_duration ON records(end-start) WHERE source='android.audio'")
        db.execSQL("CREATE INDEX IF NOT EXISTS corrections ON records(corrects)")
        db.execSQL("CREATE TABLE IF NOT EXISTS tombstones(hash TEXT PRIMARY KEY)")
        db.execSQL("CREATE TABLE IF NOT EXISTS phone_backup(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS phone_drive_backup(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
        archives = DriveArchiveStore(storage)
        db.execSQL("CREATE TABLE IF NOT EXISTS phone_backup_pending(id TEXT PRIMARY KEY, receipt BLOB NOT NULL)")
        // An interrupted upload never exposes its provisional locators, including after a restart.
        db.execSQL("""CREATE TABLE IF NOT EXISTS phone_backup_lines(
            root TEXT NOT NULL, pending INTEGER NOT NULL, point TEXT NOT NULL, data BLOB NOT NULL,
            PRIMARY KEY(root,pending))""")
        db.execSQL("DELETE FROM phone_backup_lines WHERE pending=1")
        db.execSQL("""CREATE TRIGGER IF NOT EXISTS delete_backup_lines AFTER DELETE ON records
            BEGIN DELETE FROM phone_backup_lines WHERE root=OLD.id; END""")
        db.execSQL("""CREATE TRIGGER IF NOT EXISTS correct_backup_lines AFTER INSERT ON records WHEN NEW.corrects IS NOT NULL
            BEGIN DELETE FROM phone_backup_lines WHERE root=NEW.corrects; END""")
        backupConfigured = db.rawQuery("SELECT 1 FROM phone_backup WHERE slot=1", emptyArray<String>()).use { it.moveToFirst() }
        val hasCaptureScope = db.rawQuery("PRAGMA table_info(records)", emptyArray<String>()).use { cursor ->
            val name = cursor.getColumnIndexOrThrow("name")
            var present = false
            while (cursor.moveToNext()) if (cursor.getString(name) == "capture_scope") present = true
            present
        }
        if (!hasCaptureScope) db.execSQL("ALTER TABLE records ADD COLUMN capture_scope INTEGER NOT NULL DEFAULT 0")
        if (!db.rawQuery("SELECT 1 FROM pragma_table_info('records') WHERE name='export_received'", emptyArray<String>())
                .use { it.moveToFirst() }) {
            db.execSQL("ALTER TABLE records ADD COLUMN export_received TEXT")
        }
        transaction {
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_connection (slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_pairing_keys (hub TEXT PRIMARY KEY, public TEXT NOT NULL, wrapped TEXT NOT NULL)")
            // Local-only, remote and legacy terminal states have no authenticated destination.
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_records (id TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT)")
            db.execSQL("CREATE TABLE IF NOT EXISTS sync_deletes (id TEXT PRIMARY KEY)")
            db.execSQL("""CREATE TABLE IF NOT EXISTS text_sync(
                root TEXT PRIMARY KEY, slot TEXT NOT NULL, state TEXT,
                withdraw INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1)""")
            // Unsent work belongs to the encrypted vault, never to the disposable viewing cache.
            db.execSQL("CREATE TABLE IF NOT EXISTS shared_writes (id TEXT PRIMARY KEY, roots TEXT NOT NULL, data TEXT NOT NULL, blocked INTEGER NOT NULL)")
            db.execSQL("CREATE TABLE IF NOT EXISTS record_deliveries (hub TEXT NOT NULL, id TEXT NOT NULL, device TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, PRIMARY KEY(hub,id))")
            db.execSQL("CREATE INDEX IF NOT EXISTS record_deliveries_by_id ON record_deliveries(id)")
            db.execSQL("CREATE TABLE IF NOT EXISTS summary_deliveries (hub TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(hub,id))")
            db.execSQL("CREATE INDEX IF NOT EXISTS summary_deliveries_by_id ON summary_deliveries(id)")
            // These tables stay local. The old sent column has no destination and is ignored.
            db.execSQL("CREATE TABLE IF NOT EXISTS own_summaries(id TEXT PRIMARY KEY, record_ids TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, points TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0)")
            db.execSQL("CREATE INDEX IF NOT EXISTS summary_first_record ON own_summaries(json_extract(record_ids,'$[0]'))")
            db.execSQL("CREATE TABLE IF NOT EXISTS mac_summaries(id TEXT PRIMARY KEY, record_ids TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, points TEXT NOT NULL)")
            for (table in listOf("own_summaries", "mac_summaries")) {
                val hasSources = db.rawQuery("SELECT 1 FROM pragma_table_info('$table') WHERE name='point_sources'", emptyArray<String>())
                    .use { it.moveToFirst() }
                if (!hasSources) db.execSQL("ALTER TABLE $table ADD COLUMN point_sources TEXT")
            }
            db.execSQL("CREATE TABLE IF NOT EXISTS summary_exclusions(id TEXT PRIMARY KEY)")
            db.execSQL("CREATE TABLE IF NOT EXISTS restored_edit_conflicts(id TEXT PRIMARY KEY)")
            db.execSQL("""CREATE TRIGGER IF NOT EXISTS delete_restored_edit_conflict AFTER DELETE ON records
                BEGIN DELETE FROM restored_edit_conflicts WHERE id=OLD.id; END""")
            db.execSQL("""CREATE TABLE IF NOT EXISTS phone_relisten(
                root TEXT PRIMARY KEY, batch TEXT NOT NULL, lines TEXT NOT NULL, finished_hub TEXT, finished_device TEXT)""")
            db.execSQL("""CREATE TRIGGER IF NOT EXISTS delete_phone_relisten AFTER DELETE ON records
                BEGIN DELETE FROM phone_relisten WHERE root=OLD.id; END""")
            localActivities.create()
            conversationAliases.create()
            rememberedVoices.create()
            db.execSQL("CREATE TABLE IF NOT EXISTS pending_activity_audio(id TEXT PRIMARY KEY, ref TEXT)")
            db.execSQL("CREATE TABLE IF NOT EXISTS pending_remote_audio(id TEXT PRIMARY KEY)")
            db.execSQL("CREATE TABLE IF NOT EXISTS pending_explicit_audio(ref TEXT PRIMARY KEY, cutoff INTEGER)")
            migrateAudioReceipts()
            // The final text version of every root a phone summary was written from; null for older summaries.
            val hasRevisions = db.rawQuery("SELECT 1 FROM pragma_table_info('own_summaries') WHERE name='record_revisions'", emptyArray<String>())
                .use { it.moveToFirst() }
            if (!hasRevisions) db.execSQL("ALTER TABLE own_summaries ADD COLUMN record_revisions TEXT")
            val hasAliasRevisions = db.rawQuery("SELECT 1 FROM pragma_table_info('own_summaries') WHERE name='participant_alias_revisions'", emptyArray<String>())
                .use { it.moveToFirst() }
            if (!hasAliasRevisions) db.execSQL("ALTER TABLE own_summaries ADD COLUMN participant_alias_revisions TEXT")
            val hasSpellings = db.rawQuery("SELECT 1 FROM pragma_table_info('own_summaries') WHERE name='name_spellings'", emptyArray<String>())
                .use { it.moveToFirst() }
            if (!hasSpellings) db.execSQL("ALTER TABLE own_summaries ADD COLUMN name_spellings TEXT")
            migrateWeChatStorage(hasColumn = { column ->
                db.rawQuery("SELECT 1 FROM pragma_table_info('records') WHERE name=?", arrayOf(column))
                    .use { it.moveToFirst() }
            }, execute = db::execSQL)
            migrateDeliveryScope()
            // The phone only shows and counts summaries it wrote itself; the old computer cache is never read again.
            db.delete("mac_summaries", null, null)
        }
        // 0.3 的手机端整理已撤下，派生文本不再展示，也不再维护：升级时直接删掉。
        db.execSQL("DROP TABLE IF EXISTS summary_sources")
        db.execSQL("DROP TABLE IF EXISTS conversation_summaries")
        // The model the user filled in for "AI 总结"; its API key stays in this encrypted database.
        db.execSQL("CREATE TABLE IF NOT EXISTS summary_model(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS transcription_model(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS summary_known_terms(slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL)")
        val connection = syncConnection()
        operationDestination = connection.liveDestination()
        withOperationJournal { }
        clearPreviousRecentDeliveries()
        db.execSQL("""CREATE TABLE IF NOT EXISTS segment_registered(
            hub TEXT, device TEXT, root TEXT, manifest TEXT, PRIMARY KEY(hub, device, root))""")
        db.execSQL("""CREATE TRIGGER IF NOT EXISTS remove_segment_registration AFTER DELETE ON records
            BEGIN DELETE FROM segment_registered WHERE root=OLD.id; END""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS segment_cursor(
            hub TEXT, device TEXT, role TEXT, seq INTEGER, pending TEXT, PRIMARY KEY(hub, device, role))""")
        segmentJournal = SegmentDeleteJournal(storage)
        restoreFence()
        // A broken backup profile must never block the local recorder.
        archiveConfigured = runCatching { driveArchive()?.plan?.enabled == true }.getOrDefault(false)
    }

    /** Old direct and mailbox deliveries could both apply the same request without
     * recording its first receipt. Keep each previous computer guarded across re-pairing. */
    private fun migrateAudioReceipts() {
        db.execSQL("""CREATE TABLE IF NOT EXISTS audio_purge_receipts(
            hub TEXT NOT NULL, requested INTEGER NOT NULL, received INTEGER NOT NULL,
            uncertain INTEGER NOT NULL, PRIMARY KEY(hub,requested))""")
        if (!db.rawQuery("SELECT 1 FROM pragma_table_info('audio_purge_receipts') WHERE name='uncertain'", emptyArray<String>())
                .use { it.moveToFirst() }) {
            db.execSQL("ALTER TABLE audio_purge_receipts ADD COLUMN uncertain INTEGER NOT NULL DEFAULT 1")
        }
        db.execSQL("CREATE TABLE IF NOT EXISTS legacy_audio_hubs(hub TEXT PRIMARY KEY)")
        if (db.rawQuery("SELECT 1 FROM pragma_table_info('legacy_audio_hubs') WHERE name='checked'", emptyArray<String>())
                .use { it.moveToFirst() }) return
        db.execSQL("ALTER TABLE legacy_audio_hubs ADD COLUMN checked INTEGER NOT NULL DEFAULT 0")
        db.execSQL("""INSERT OR IGNORE INTO legacy_audio_hubs(hub)
            SELECT hub FROM sync_pairing_keys UNION SELECT hub FROM record_deliveries""")
        syncConnection()?.optionalString("hub")?.let {
            db.execSQL("INSERT OR IGNORE INTO legacy_audio_hubs(hub) VALUES(?)", arrayOf(it))
        }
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
        transaction { writeSummaryModel(data) }
        changes.value++
    }

    private fun writeSummaryModel(data: JSONObject?) {
        if (data == null) db.delete("summary_model", null, null)
        else db.execSQL("INSERT OR REPLACE INTO summary_model VALUES(1,?)", arrayOf(data.toString()))
        if (data?.optBoolean("enabled") != true) summaryTerms.clear()
    }

    /** Both models, including their keys, are committed in the phone's existing encrypted database. */
    @Synchronized internal fun saveCopiedModelSettings(summary: JSONObject?, transcription: TranscriptionSettings?) {
        transaction {
            if (summary != null) writeSummaryModel(summary)
            if (transcription != null) saveTranscriptionSettings(transcription.copy(quality = transcriptionSettings().quality))
        }
        if (summary != null) changes.value++
    }

    @Synchronized internal fun transcriptionSettings(): TranscriptionSettings =
        db.rawQuery("SELECT data FROM transcription_model WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) TranscriptionSettings.fromVault(JSONObject(it.getString(0))) else TranscriptionSettings()
        }

    @Synchronized internal fun saveTranscriptionSettings(settings: TranscriptionSettings) {
        db.execSQL("INSERT OR REPLACE INTO transcription_model VALUES(1,?)", arrayOf(settings.vaultJson().toString()))
    }

    private fun storedSummaryKnownTerms(): List<String> =
        db.rawQuery("SELECT data FROM summary_known_terms WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) decodeSummaryKnownTerms(JSONArray(it.getString(0))).orEmpty() else emptyList()
        }

    @Synchronized internal fun summaryKnownTerms() = summaryTerms.terms()

    @Synchronized internal fun summaryKnownTermsHash(destination: SyncDestination) = summaryTerms.requestHash(destination)

    @Synchronized internal fun receiveSummaryKnownTerms(destination: SyncDestination, value: JSONArray?) =
        summaryTerms.receive(destination, value)

    /** The current backend's known terms with that backend, read together; null when none may be used now. */
    @Synchronized internal fun currentSummaryTerms(): Pair<SyncDestination, List<String>>? = summaryTerms.current()

    /**
     * Times of this phone's recordings that may still back a locally confirmed name: public, not excluded, not
     * deleted. Independent of any connection.
     */
    @Synchronized internal fun localSummaryTermTimes(ids: Set<String>): Map<String, Long> {
        val current = askRevisions(ids).keys
        val local = current - restrictedSummaryInputs(current, null)
        if (local.isEmpty()) return emptyMap()
        return db.rawQuery("SELECT r.id,r.start FROM json_each(?) i CROSS JOIN records r ON r.id=i.value",
            arrayOf(JSONArray(local).toString())).use { c ->
            buildMap { while (c.moveToNext()) put(c.getString(0), c.getLong(1)) }
        }
    }

    /** Summaries this phone wrote that still match their recordings; see [ownSummaryCurrent]. */
    @Synchronized internal fun ownSummaries(): List<ConversationSummary> =
        currentOwnSummaries(summaryRows("own_summaries", "")).map { it.first }

    /** Each of these summaries that still matches its recordings, with the [summaryInputRevisions] it matched. */
    private fun currentOwnSummaries(rows: List<ConversationSummary>, sendingTo: String? = null):
        List<Pair<ConversationSummary, Map<String, String>>> {
        if (rows.isEmpty()) return emptyList()
        // Every read checks every summarized recording, so they are checked together. Checking them one by one kept
        // the home screen waiting about half a minute on a phone with 4,000 recordings (2026-12-11).
        val roots = rows.flatMapTo(LinkedHashSet()) { it.recordIds }
        val revisions = localSummaryRevisions(roots)
        val excluded = summaryExclusions(roots)
        val names = summaryNames(revisions.keys)
        val aliases = names.mapValues { (_, entry) -> entry.labels.values.map(ParticipantAlias::revision) }
        val confirmations = mutableMapOf<Pair<String, ParticipantAlias>, Boolean>()
        return rows.mapNotNull { s ->
            val current = currentRevisions(s, revisions, excluded, aliases) ?: return@mapNotNull null
            if (sendingTo != null && !s.aliasRevisions.keys.all { id ->
                val entry = names.getValue(id)
                entry.labels.values.all { alias ->
                    confirmations.getOrPut(entry.scope to alias) {
                        conversationAliases.confirmed(sendingTo, entry.scope, alias)
                    }
                }
            }) return@mapNotNull null
            s to current
        }
    }

    /** [summaryInputRevisions] for one summary that still matches them and its names, from the values for all. */
    private fun currentRevisions(
        s: ConversationSummary, revisions: Map<String, String>, excluded: Set<String>, aliases: Map<String, List<String>>,
    ): Map<String, String>? {
        val ids = s.recordIds
        if (ids.isEmpty() || ids.toSet().size != ids.size || ids.any(excluded::contains)) return null
        val current = ids.associateWith { revisions[it] ?: return null }
        val names = ids.mapNotNull { id -> aliases[id]?.let { id to it } }.toMap()
        return current.takeIf { ownSummaryCurrent(s.recordRevisions, it) && s.aliasRevisions == names }
    }

    /** Batch equivalent of checking the current public version of every local Ask result. */
    @Synchronized internal fun askRevisions(roots: Collection<String>): Map<String, String> =
        localSummaryRevisions(roots) - summaryExclusions(roots)

    /** Batch version check. Only roots that actually have edits need the correction conflict rules. */
    private fun localSummaryRevisions(roots: Collection<String>): Map<String, String> {
        if (roots.isEmpty()) return emptyMap()
        val unique = roots.toSet()
        val local = (unique - deletedRecordIds(unique)).matching(LOCAL_ACTIVITY_RECORDS, Sources.AUDIO, prefs.device)
        val shareable = local - local.matching(
            """WITH RECURSIVE tree(root,id) AS (
                 SELECT value,value FROM json_each(?)
                 UNION SELECT t.root,r.id FROM tree t CROSS JOIN records r ON r.corrects=t.id
               ) SELECT DISTINCT t.root FROM tree t CROSS JOIN records r ON r.id=t.id WHERE r.sensitivity='private'""")
        val edits = summaryCorrections(shareable)
        return shareable.associateWith { root -> edits[root]?.id ?: root }
    }

    @Synchronized internal fun summaryCorrections(roots: Collection<String>): Map<String, HistoryRecord> {
        val edited = roots.matching("SELECT DISTINCT r.corrects FROM json_each(?) i CROSS JOIN records r ON r.corrects=i.value")
        return buildMap { for (id in edited) latestCorrection(id)?.let { put(id, it) } }
    }

    /** The window limits when a conversation ended, never its membership or privacy checks. */
    @Synchronized internal fun summaryGroups(from: Long): List<SummaryGroup> {
        val longest = db.rawQuery("SELECT MAX(end-start) FROM records WHERE source='android.audio'",
            emptyArray<String>()).use { it.moveToFirst(); it.getLong(0).coerceAtLeast(0L) }
        val reach = longest + SummaryRules.GAP_MS
        var step = 2 * reach
        var left = from - step
        var rows = summaryRecordings(left, Long.MAX_VALUE)
        while (true) {
            val groups = groupConversations(rows).filter { it.end >= from }
            val first = groups.firstOrNull() ?: return emptyList()
            // No earlier recording can reach the first group, even if it lasts as long as the longest one.
            if (first.start - reach >= left) return groups
            val earlier = left - step
            val older = summaryRecordings(earlier, left)
            if (older.isEmpty()) return groups
            rows = older + rows
            left = earlier
            step *= 2
        }
    }

    /** Grouping is repeated before and after model work. Leave transcripts in the vault until needed. */
    private fun summaryRecordings(from: Long, until: Long): List<SummaryRecording> {
        val rows = db.rawQuery(
            """SELECT id,start,end,app,sensitivity FROM records WHERE start>=? AND start<? AND source=?
               ORDER BY start,id""", arrayOf(from.toString(), until.toString(), Sources.AUDIO),
        ).use { c ->
            buildList { while (c.moveToNext()) add(SummaryRecording(c.getString(0), c.getLong(1),
                if (c.isNull(2)) null else c.getLong(2), c.getString(3), c.getString(4) == "private")) }
        }
        val edits = summaryCorrections(rows.map { it.id })
        if (edits.isEmpty()) return rows
        return rows.map { if (edits[it.id]?.sensitivity == "private") it.copy(private = true) else it }
    }

    /** One Vault read for the selected roots and edits. Preserve the same replacement fence as get(). */
    @Synchronized internal fun summaryRecords(ids: Collection<String>): Map<String, HistoryRecord> {
        if (ids.isEmpty()) return emptyMap()
        ids.forEach { accessible(it) }
        return db.rawQuery(
            """SELECT r.id,r.source,r.title,r.body,r.start,r.end,r.app,r.sensitivity,r.corrects,r.redactions,r.chat,r.extra
               FROM json_each(?) i CROSS JOIN records r ON r.id=i.value""",
            arrayOf(JSONArray(ids).toString())).use { c ->
            buildMap { while (c.moveToNext()) put(c.getString(0), c.historyRecord()) }
        }
    }

    /** The members of these ids that [sql] returns; its first argument is the ids as a JSON array. */
    private fun Collection<String>.matching(sql: String, vararg args: String): Set<String> =
        if (isEmpty()) emptySet() else db.rawQuery(sql, arrayOf(JSONArray(this).toString(), *args)).use { c ->
            buildSet { while (c.moveToNext()) add(c.getString(0)) }
        }

    /**
     * The final text version of each root when these recordings may be summarized on this phone: all recorded by
     * this phone, present, not deleted, never private, not excluded. Null when they may not.
     */
    @Synchronized internal fun summaryInputRevisions(rootIds: List<String>): Map<String, String>? {
        if (rootIds.isEmpty() || rootIds.toSet().size != rootIds.size) return null
        if (summaryExclusions(rootIds).isNotEmpty()) return null
        return localSummaryRevisions(rootIds).takeIf { it.size == rootIds.size }
    }

    /**
     * Saves a summary only if every root is still at [expectedRevisions] (read when its input was), checked in the
     * same write. The versions are stored and later sent with it.
     */
    @Synchronized internal fun saveOwnSummary(s: ConversationSummary, expectedRevisions: Map<String, String>): Boolean {
        if (expectedRevisions.keys != s.recordIds.toSet()) return false
        val saved = transaction {
            if (summaryInputRevisions(s.recordIds) != expectedRevisions ||
                summaryAliasRevisions(s.recordIds) != s.aliasRevisions) return@transaction false
            // A conversation that grew or shrank replaces the summary of its old shape.
            deleteOverlappingSummaries(s.recordIds)
            db.delete("summary_deliveries", "id=?", arrayOf(s.id))
            db.execSQL("INSERT OR REPLACE INTO own_summaries(id,record_ids,start,end,title,summary,points,point_sources,record_revisions,name_spellings,participant_alias_revisions) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                arrayOf<Any?>(s.id, JSONArray(s.recordIds).toString(), s.start, s.end, s.title, s.summary,
                    JSONArray(s.points).toString(), s.pointSources?.toSourceJson()?.toString(),
                    JSONObject(expectedRevisions).toString(), s.nameSpellings.takeIf { it.isNotEmpty() }?.toSpellingJson()?.toString(),
                    s.aliasRevisions.takeIf { it.isNotEmpty() }?.let(::aliasVersionJson)?.toString()))
            true
        }
        if (!saved) return false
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
                if (get(id)?.source == Sources.AUDIO) markSummaryExclusion(id, connection)
            }
        }
        changes.value++
        if (destination != null) onSendableChange()
    }

    private fun markSummaryExclusion(id: String, connection: JSONObject?) {
        val destination = connection.liveDestination()
        db.execSQL("UPDATE record_deliveries SET state='sending' WHERE id=? AND state='confirmed'", arrayOf(id))
        // Uploads from before delivery tracking carry no destination. The current pairing gets the mark again.
        if (destination != null && connection?.optBoolean("replayLegacy") == false && syncState(id) == "confirmed") {
            db.delete("sync_records", "id=?", arrayOf(id))
            trackRecordAttempt(destination, id)
        }
        db.execSQL("INSERT INTO summary_exclusions VALUES(?)", arrayOf(id))
        withdrawArchive()
        dirtyTextSync(id)
        deleteSummariesForRecord(id)
    }

    /**
     * Own summaries this destination has not settled, once it confirmed every root and holds each text version the
     * summary was written from (it confirmed the edit, or sent the edit itself).
     */
    @Synchronized internal fun unsentSummaries(
        destination: SyncDestination, limits: SummaryRecordLimits = SummaryRecordLimits(),
        include: (ConversationSummary) -> Boolean = { true },
    ): List<ConversationSummary> {
        if (!isActive(destination) || summaryModel()?.optBoolean("enabled") != true) return emptyList()
        val unsent = summaryRows("own_summaries", "WHERE id NOT IN (SELECT id FROM summary_deliveries WHERE hub=?)", arrayOf(destination.hub))
        val candidates = currentOwnSummaries(unsent.filter { it.recordIds.size <= limits.perScene }, destination.hub)
        return limits.batch(candidates, include) { s, current ->
            // A legacy hub checks membership only within four hours of the first
            // root. A stale reply is final, so wait for an upgrade before sending
            // a scene whose last start is outside that window. Its end can be later.
            if (limits.legacy && s.recordIds.size > 1 && db.rawQuery(
                    """SELECT max(r.start) - min(r.start) FROM json_each(?) i CROSS JOIN records r ON r.id=i.value""",
                    arrayOf(JSONArray(s.recordIds).toString())).use { it.moveToFirst(); it.getLong(0) > 4 * 3_600_000L }
            ) return@batch false
            val ids = current.keys + current.values
            val confirmed = ids.matching(
                """SELECT d.id FROM json_each(?) i CROSS JOIN record_deliveries d ON d.id=i.value
                   WHERE d.hub=? AND d.device=? AND d.state='confirmed'""", destination.hub, destination.device)
            val received = (current.values.toSet() - confirmed).matching(
                """SELECT r.id FROM json_each(?) i CROSS JOIN records r ON r.id=i.value
                   CROSS JOIN sync_records s ON s.id=r.id WHERE s.state='remote' AND r.sync_hub=?""", destination.hub)
            summaryDeliverable(current, confirmed::contains, received::contains) &&
                restrictedSummaryInputs(s.recordIds, destination.hub).isEmpty()
        }
    }

    private fun remoteCorrectionFrom(hub: String, id: String): Boolean = db.rawQuery(
        "SELECT 1 FROM records r JOIN sync_records s USING(id) WHERE r.id=? AND s.state='remote' AND r.sync_hub=?",
        arrayOf(id, hub),
    ).use { it.moveToFirst() }

    // A cached summary can predate a privacy correction or contain wording pulled from another hub.
    // Without a destination all remote versions are restricted, including ones without a recorded origin.
    private fun restrictedSummaryInputs(ids: Collection<String>, hub: String?): Set<String> {
        val foreign = if (hub == null) "s.state='remote'" else "(s.state='remote' AND r.sync_hub IS NOT ?)"
        return ids.matching(
            """WITH RECURSIVE tree(root,id) AS (
                 SELECT value,value FROM json_each(?)
                 UNION SELECT t.root,r.id FROM tree t CROSS JOIN records r ON r.corrects=t.id
               ) SELECT DISTINCT t.root FROM tree t CROSS JOIN records r ON r.id=t.id
                 LEFT JOIN sync_records s ON s.id=r.id
                 WHERE r.sensitivity='private' OR $foreign""", *listOfNotNull(hub).toTypedArray())
    }

    @Synchronized internal fun markSummariesSent(destination: SyncDestination, sent: List<ConversationSummary>, processed: Set<String>) {
        if (!isActive(destination)) return
        transaction {
            for (summary in sent) {
                if (summary.id !in processed || summaryRows("own_summaries", "WHERE id=?", arrayOf(summary.id)).singleOrNull() != summary) continue
                db.execSQL("INSERT OR IGNORE INTO summary_deliveries VALUES(?,?)", arrayOf(destination.hub, summary.id))
            }
        }
    }

    /** What the list, detail, search and sharing show: only summaries this phone wrote and that are still current. */
    @Synchronized internal fun summaries(): List<ConversationSummary> = ownSummaries()

    private fun summaryRows(table: String, where: String, args: Array<String> = emptyArray()): List<ConversationSummary> {
        val revisions = if (table == "own_summaries") "record_revisions" else "NULL"
        val spellings = if (table == "own_summaries") "name_spellings" else "NULL"
        val aliases = if (table == "own_summaries") "participant_alias_revisions" else "NULL"
        // 25k root IDs plus their versions exceed a 2 MiB CursorWindow. Bound
        // the initial row and fetch continuations only for long JSON fields.
        // SQLite substr counts Unicode code points, independently of UTF-16.
        val chunk = 32 * 1024
        val fields = listOf("record_ids", "points", "point_sources", revisions, spellings, aliases)
        val projection = fields.joinToString(",") { "substr($it,1,$chunk)" }
        return db.rawQuery("SELECT id,start,end,title,summary,$projection FROM $table $where ORDER BY start", args).use { c ->
            fun json(index: Int): String? {
                val first = c.getString(5 + index) ?: return null
                if (first.length < chunk) return first
                val result = StringBuilder(first)
                val sql = "SELECT substr(${fields[index]},?,$chunk) FROM $table WHERE id=?"
                var offset = chunk + 1
                while (true) {
                    val next = db.rawQuery(sql, arrayOf(offset.toString(), c.getString(0))).use {
                        check(it.moveToFirst())
                        it.getString(0)
                    }
                    result.append(next)
                    if (next.length < chunk) return result.toString()
                    offset += chunk
                }
            }
            buildList {
                while (c.moveToNext()) {
                    val ids = JSONArray(requireNotNull(json(0))); val points = JSONArray(requireNotNull(json(1)))
                    val summary = ConversationSummary(c.getString(0), List(ids.length(), ids::getString), c.getLong(1), c.getLong(2),
                        c.getString(3), c.getString(4), List(points.length(), points::getString),
                        json(2)?.let { decodePointSources(JSONArray(it), points.length()) },
                        json(3)?.let { decodeRecordRevisions(JSONObject(it)) },
                        json(4)?.let { decodeNameSpellings(JSONArray(it)) }.orEmpty(),
                        json(5)?.let { encodedText ->
                            val encoded = JSONObject(encodedText)
                            encoded.keys().asSequence().associateWith { root ->
                                encoded.getJSONArray(root).let { versions -> List(versions.length(), versions::getString) }
                            }
                        }.orEmpty())
                    add(summary.withCurrentSources { id -> get(id)?.let { latestCorrection(id) ?: it } })
                }
            }
        }
    }

    /** The old computer-written cache. Emptied on every open and never filled again; kept for older callers. */
    @Synchronized internal fun macSummaries(): List<ConversationSummary> = summaryRows("mac_summaries", "")
    /** Same source/ref returns its original ID, so an interrupted audio publish can finish its metadata.
     * Permission and tombstone rejection still return null; duplicates never rewrite the original. */
    fun ingest(draft: Draft): String? = ingest(draft, ZoneOffset.UTC)

    @Synchronized internal fun ingest(
        draft: Draft, offset: ZoneOffset, localOnlyAudio: Boolean = false, freshMicrophone: Boolean = false,
    ): String? = ingestDraft(draft, offset, localOnlyAudio, freshMicrophone = freshMicrophone)

    @Synchronized internal fun weChatUploadDestination(): SyncDestination? = weChatPairing(syncConnection())

    @Synchronized internal fun weChatMemory(): WeChatMemory =
        db.rawQuery("SELECT data FROM wechat_import_memory WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) WeChatMemory.decode(it.getString(0)) else WeChatMemory()
        }

    @Synchronized internal fun previousWeChatImport(batch: WeChatBatch): WeChatImportCounts? =
        db.rawQuery("SELECT 1 FROM wechat_import_batches WHERE ref=?", arrayOf(batch.identity)).use {
            if (it.moveToFirst()) WeChatImportCounts(0, batch.skipped, batch.messages.size - batch.skipped) else null
        }

    @Synchronized internal fun importWeChat(
        destination: SyncDestination, batch: WeChatBatch, ownerChoice: WeChatOwnerChoice?, chatName: String,
    ): WeChatImportCounts? {
        if (weChatUploadDestination() != destination) return null
        previousWeChatImport(batch)?.let { return it }
        val memory = weChatMemory().withOwnerChoice(batch.speakers, ownerChoice)
        val owners = memory.knownOwners(batch.speakers)
        val speakers = batch.others(owners)
        val matched = memory.matchingChat(speakers)
        val records = batch.records(chatName, owners)
        val inserted = transaction {
            val ids = records.mapNotNull { (draft, time) ->
                val reference = requireNotNull(draft.sourceRef)
                val exists = db.rawQuery("SELECT 1 FROM records WHERE source=? AND ref=?", arrayOf(draft.source, reference))
                    .use { it.moveToFirst() }
                if (exists || hasTombstone(draft.source + ":" + reference)) null
                else checkNotNull(ingestDraft(draft, time.offset, localOnlyAudio = false, weChatImport = true))
            }
            val updated = memory.rememberChat(matched?.takeIf { it.name == chatName }, speakers, chatName, System.currentTimeMillis())
            db.execSQL("INSERT OR REPLACE INTO wechat_import_memory VALUES(1,?)", arrayOf(updated.json().toString()))
            db.execSQL("INSERT INTO wechat_import_batches VALUES(?)", arrayOf(batch.identity))
            ids
        }
        if (inserted.isNotEmpty()) {
            changes.value++
            withOperationJournal(destination) { inserted.forEach(::uploadQueued) }
            onSendableChange()
        }
        return WeChatImportCounts(inserted.size, batch.skipped, records.size - inserted.size)
    }

    @Synchronized internal fun correctConversationLine(root: String, edit: TranscriptLineCorrection, input: String): String {
        val record = get(root) ?: throw TranscriptLineConflict(null, null)
        requireLocalActivityRecords(setOf(root))
        val current = latestCorrection(root) ?: record
        val body = replaceTranscriptLine(current.id, current.body, edit, input)
        val draft = Draft(Sources.CORRECTION, current.title, body,
            start = maxOf(System.currentTimeMillis(), current.start + 1), method = "manual",
            private = record.sensitivity == "private" || current.sensitivity == "private", corrects = root)
        return checkNotNull(ingestDraft(draft, ZoneOffset.UTC, false, edit))
    }

    /** Changes only who said one line. Voices, the self speaker and transcription never read it. */
    @Synchronized internal fun correctConversationSpeaker(root: String, edit: TranscriptLineCorrection, speaker: String): String {
        require(edit.originalSpeaker != null)
        val record = get(root) ?: throw TranscriptLineConflict(null, null)
        requireLocalActivityRecords(setOf(root))
        val current = latestCorrection(root) ?: record
        val body = replaceTranscriptSpeaker(current.id, current.body, edit, speaker)
        val draft = Draft(Sources.CORRECTION, current.title, body,
            start = maxOf(System.currentTimeMillis(), current.start + 1), method = "manual",
            private = record.sensitivity == "private" || current.sensitivity == "private", corrects = root)
        return checkNotNull(ingestDraft(draft, ZoneOffset.UTC, false, edit))
    }

    private fun participantScope(root: String): String = participantScope(root, wire(root))

    private fun participantScope(root: String, wire: String?): String {
        val scene = wire?.let(::JSONObject)?.optJSONObject("context")?.optJSONObject("extra")
            ?.optString("conversation_scene_id")?.takeIf(conversationSceneId::matches)
        return conversationAliases.scope(root, scene)
    }

    private fun aliasLine(body: String, participant: String) =
        body.lineSequence().indexOfFirst { numberedParticipant(it) == participant }

    private fun aliasRoots(scope: String): List<Pair<HistoryRecord, HistoryRecord>> {
        val roots = conversationAliases.roots(scope)
        val originals = summaryRecords(roots).filterValues { it.source == Sources.AUDIO && it.corrects == null }
        val edits = summaryCorrections(originals.keys)
        return roots.mapNotNull { id -> originals[id]?.let { it to (edits[id] ?: it) } }
    }

    /** Names of participants in [body], plus [also]: those a changed line originally belonged to. */
    @Synchronized internal fun participantAliases(
        root: String, body: String, allowPrivate: Boolean = true, also: Set<String> = emptySet(),
    ): Map<String, ParticipantAlias> {
        val scope = participantScope(root)
        val aliases = conversationAliases.forScope(scope)
        if (!allowPrivate && aliases.isNotEmpty() && aliasRoots(scope).any(::privateAliasRoot)) return emptyMap()
        return aliases.filter { (participant, alias) ->
            (allowPrivate || !alias.private) && (participant in also || aliasLine(body, participant) >= 0)
        }
    }

    /** Participants whose line was changed to someone else, so "Restore" can still name them. */
    @Synchronized internal fun changedSpeakerParticipants(root: String, current: HistoryRecord): Set<String> =
        previousConversationEdits(root, current).speakers.values.mapNotNullTo(mutableSetOf()) { label ->
            label.takeIf { it.startsWith("对方 ") }?.drop(3)
        }

    private fun privateAliasRoot(pair: Pair<HistoryRecord, HistoryRecord>) =
        pair.first.sensitivity == "private" || pair.second.sensitivity == "private"

    private data class SummaryNames(val scope: String, val labels: Map<String, ParticipantAlias>)

    /** Read each named scene once per snapshot, including members outside the requested roots for privacy. */
    private fun summaryNames(roots: Collection<String>): Map<String, SummaryNames> {
        if (roots.isEmpty()) return emptyMap()
        val named = conversationAliases.scopes()
        if (named.isEmpty()) return emptyMap()
        val scenes = db.rawQuery(
            """SELECT r.id,json_extract(r.wire,'$.context.extra.conversation_scene_id')
               FROM json_each(?) i CROSS JOIN records r ON r.id=i.value""",
            arrayOf(JSONArray(roots).toString())).use { c ->
            buildMap { while (c.moveToNext()) put(c.getString(0), c.getString(1)) }
        }
        val byScope = mutableMapOf<String, Map<String, Map<String, ParticipantAlias>>>()
        return buildMap {
            for (root in roots) {
                val scope = conversationAliases.scope(root, scenes[root]?.takeIf(conversationSceneId::matches))
                if (scope !in named) continue
                val members = byScope.getOrPut(scope) {
                    val aliases = conversationAliases.forScope(scope).filterValues { !it.private }
                    if (aliases.isEmpty()) return@getOrPut emptyMap()
                    val versions = aliasRoots(scope)
                    if (versions.any(::privateAliasRoot)) return@getOrPut emptyMap()
                    versions.associate { (original, version) ->
                        original.id to aliases.filterKeys { aliasLine(version.body, it) >= 0 }
                    }
                }
                members[root]?.takeIf { it.isNotEmpty() }?.let { put(root, SummaryNames(scope, it)) }
            }
        }
    }

    @Synchronized internal fun summaryAliases(roots: Collection<String>): Map<String, Map<String, ParticipantAlias>> =
        summaryNames(roots).mapValues { it.value.labels }

    @Synchronized internal fun summaryAliasRevisions(roots: Collection<String>): Map<String, List<String>> =
        summaryNames(roots).mapValues { (_, entry) -> entry.labels.values.map(ParticipantAlias::revision) }

    @Synchronized internal fun voiceRecord(root: String): HistoryRecord? {
        val row = get(root) ?: return null
        if (row.corrects != null || row.source != "android.audio" || row.sensitivity != "normal" || row.redactions != 0 ||
            latestCorrection(root) != null || !canCorrectConversationLine(root) ||
            aliasRoots(participantScope(root)).any(::privateAliasRoot)) return null
        return row
    }

    @Synchronized internal fun savedVoices(withVectors: Boolean = false, comparingTo: String? = null,
        picking: Boolean = false): List<VoiceEntry> {
        check(segmentJournal.status() == null)
        val saved = rememberedVoices.read(withVectors)
        if ((!picking && comparingTo == null) || saved.isEmpty()) return saved
        // One Android conversation may have several 30-second History roots.
        // Retain this root for the "already saved" state. Sibling roots are
        // not independent examples, and private scenes stay out of suggestions.
        val current = comparingTo?.let(::participantScope)
        val eligible = mutableMapOf<String, Boolean>()
        return saved.filter { voice ->
            if (voice.root == comparingTo) return@filter true
            val scope = participantScope(voice.root)
            scope != current && eligible.getOrPut(scope) { aliasRoots(scope).none(::privateAliasRoot) }
        }
    }

    @Synchronized internal fun editVoice(id: String, expected: String, replacement: String?) {
        check(segmentJournal.status() == null)
        if (replacement != null) require(replacement.isNotEmpty() && normalizeParticipantName(replacement) == replacement)
        transaction { rememberedVoices.edit(id, expected, replacement) }
        changes.value++
    }

    @Synchronized internal fun setParticipantAlias(root: String, revision: String, line: Int, expected: String?,
        input: String, sameScene: Set<String>, teaching: PreparedVoice? = null) {
        val name = requireNotNull(normalizeParticipantName(input)).takeIf(String::isNotEmpty)
        var nameChanged = true
        transaction {
            requireLocalActivityRecords(setOf(root))
            val current = latestCorrection(root) ?: checkNotNull(get(root))
            check(current.id == revision)
            val participant = checkNotNull(current.body.split('\n').getOrNull(line)?.let(::numberedParticipant))
            val scope = participantScope(root)
            val previous = conversationAliases.forScope(scope)[participant]
            check(previous?.revision == expected)
            // Previously recorded pieces can still be proven by AudioLedger on this phone.
            val scopes = (sameScene + root).filter(::canCorrectConversationLine).map(::participantScope).toSet()
            val private = scopes.any { aliasRoots(it).any(::privateAliasRoot) }
            if (teaching != null) {
                val source = teaching.source
                check(!private && revision == root && source.root == root && source.anchor == line &&
                    source.participant == participant && voiceRecord(root) != null &&
                    source.parts.isNotEmpty() && source.parts.all {
                        it.clip.recordId == root && hasPlayableAudioTranscript(it.clip.clipId, root)
                    })
                rememberedVoices.remember(checkNotNull(name), teaching)
                nameChanged = previous?.name != name
                if (!nameChanged) return@transaction
            }
            for (memberScope in scopes) {
                val affected = aliasRoots(memberScope).filter { (_, version) -> aliasLine(version.body, participant) >= 0 }
                if (affected.isEmpty()) continue
                conversationAliases.write(memberScope, ParticipantAlias(participant, name, Ids.next(), private), local = true)
                affected.forEach { (record, _) -> deleteSummariesForRecord(record.id) }
            }
            if (private) withdrawArchive()
        }
        changes.value++
        if (nameChanged && syncConnection().liveDestination() != null) onSendableChange()
    }

    @Synchronized internal fun pendingParticipantAliases(destination: SyncDestination, limit: Int): List<AliasWrite> {
        if (!isActive(destination)) return emptyList()
        return conversationAliases.pending(destination.hub).asSequence().mapNotNull { (scope, alias, expected) ->
            val roots = aliasRoots(scope)
            if (roots.any(::privateAliasRoot)) return@mapNotNull null
            roots.firstNotNullOfOrNull { (root, version) ->
                val line = aliasLine(version.body, alias.participant)
                if (line < 0 || !canCorrectConversationLine(root.id) || deliveryState(destination, root.id) != "confirmed" ||
                    (version.id != root.id && deliveryState(destination, version.id) != "confirmed" &&
                        !remoteCorrectionFrom(destination.hub, version.id))) null
                else AliasWrite(scope, root.id, version.id, line, alias, expected)
            }
        }.take(limit).toList()
    }

    @Synchronized internal fun confirmParticipantAlias(destination: SyncDestination, write: AliasWrite, reply: JSONObject) {
        if (!isActive(destination) || conversationAliases.forScope(write.scope)[write.alias.participant] == null) return
        if (reply.optBoolean("conflict") && !reply.has("alias_revision")) return
        val confirmed = reply.optString("alias_revision").takeIf { !reply.isNull("alias_revision") && it.isNotEmpty() }
        conversationAliases.confirm(destination.hub, write.scope, write.alias.participant, write.alias.revision, confirmed)
    }

    private fun receiveParticipantAlias(destination: SyncDestination, change: AliasChange) {
        if (!canCorrectConversationLine(change.recordId)) return
        val scope = participantScope(change.recordId)
        val roots = aliasRoots(scope)
        val current = roots.firstOrNull { it.first.id == change.recordId }?.second ?: return
        if (roots.any(::privateAliasRoot) ||
            current.body.split('\n').getOrNull(change.lineIndex)?.let(::numberedParticipant) != change.alias.participant) return
        val previous = conversationAliases.forScope(scope)[change.alias.participant]
        val pending = conversationAliases.pending(destination.hub).any { (key, alias) ->
            key == scope && alias.participant == change.alias.participant
        }
        // Preserve an edit that was still in progress locally when the remote change arrived.
        if (pending && previous != null) {
            conversationAliases.confirm(destination.hub, scope, previous.participant, previous.revision, change.alias.revision)
            return
        }
        if (previous == change.alias) return
        conversationAliases.write(scope, change.alias, local = false)
        conversationAliases.confirm(destination.hub, scope, change.alias.participant, change.alias.revision, change.alias.revision)
        roots.forEach { (root, _) -> deleteSummariesForRecord(root.id) }
    }

    private fun ingestDraft(
        draft: Draft, offset: ZoneOffset, localOnlyAudio: Boolean,
        edit: TranscriptLineCorrection? = null, weChatImport: Boolean = false, freshMicrophone: Boolean = false,
    ): String? {
        // Background capture remains microphone-only. User-initiated WeChat imports enter as an atomic batch.
        val manual = draft.source in setOf(Sources.NOTE, Sources.CORRECTION) || weChatImport
        require(weChatImport == (draft.source == Sources.WECHAT))
        require(!localOnlyAudio || draft.source == Sources.AUDIO)
        if (!manual && (draft.source != Sources.AUDIO || (!localOnlyAudio && !prefs.enabled(draft.source)))) return null
        require(draft.source.matches(Regex("[a-z0-9_]+(\\.[a-z0-9_]+)+")))
        val bodyLength = if (weChatImport) draft.body.codePointCount(0, draft.body.length) else draft.body.length
        require(bodyLength <= 200000 && draft.title.isNotBlank())
        require(draft.end == null || draft.end >= draft.start)
        require(draft.method in setOf("ax","ocr","asr","db","file","hook","api","manual"))
        require((draft.source == Sources.CORRECTION) == (draft.corrects != null))
        if (draft.corrects != null) require(get(draft.corrects) != null) { "原记录已删除" }
        val ref = draft.sourceRef?.let { if (weChatImport) it else hash(prefs.device + ":" + draft.source + ":" + it) }
        if (ref != null && hasTombstone(draft.source + ":" + ref)) return null
        val filteredTitle = Secrets.redact(draft.title)
        val title = if (weChatImport) weChatTitleForStorage(filteredTitle.text) else {
            val points = filteredTitle.text.replace(Regex("\\s+"), " ").codePoints().limit(200).toArray()
            String(points, 0, points.size)
        }
        val body = Secrets.redact(draft.body)
        val app = draft.app?.let { Secrets.redact(it) }
        val chat = draft.chat?.let(Secrets::redact)
        var extraRedactions = 0
        val extra = JSONObject()
        for ((key, value) in draft.extra) {
            require(value is String || value is Int || value is Long || value is Double || value is Boolean)
            if (value is String) {
                val safe = Secrets.redact(value)
                extraRedactions += safe.count
                extra.put(key, safe.text)
            } else extra.put(key, value)
        }
        val redactions = filteredTitle.count + body.count + (app?.count ?: 0) + (chat?.count ?: 0) + extraRedactions
        val sensitivity = if (draft.private) "private" else if (redactions > 0) "redacted" else "normal"
        val id = Ids.next()
        fun time(value: Long): String = if (offset == ZoneOffset.UTC) iso(value)
            else Instant.ofEpochMilli(value).atOffset(offset).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME)
        val wire = JSONObject().put("schema", 1).put("id", id).put("device", prefs.device).put("source", draft.source)
            .put("title", title).put("body", body.text).put("kind", if (draft.end == null) "event" else "span")
            .put("t_start", time(draft.start)).put("sensitivity", sensitivity).put("redactions", redactions)
            .put("capture", JSONObject().put("method", draft.method))
        draft.end?.let { wire.put("t_end", time(it)) }
        val draftContext = JSONObject()
        app?.let { draftContext.put("app", it.text) }
        chat?.let { draftContext.put("chat", it.text) }
        if (extra.length() > 0) draftContext.put("extra", extra)
        if (draftContext.length() > 0) wire.put("context", draftContext)
        if (draft.source == Sources.AUDIO && draft.method == "asr") {
            draft.conversationScene?.takeIf(conversationSceneId::matches)?.let { scene ->
                val context = wire.optJSONObject("context") ?: JSONObject()
                wire.put("context", context.put("extra", extra.put("conversation_scene_id", scene)))
            }
        }
        ref?.let { wire.put("source_ref", it) }
        draft.corrects?.let { wire.put("corrects", it) }
        edit?.let {
            val safe = it.copy(originalText = Secrets.redact(it.originalText).text)
            wire.put("context", JSONObject().put("extra", JSONObject().put(it.key, safe.wire())))
        }
        return insertLocalRecord(wire, localOnlyAudio, weChatImport, extra.takeIf { draft.extra.isNotEmpty() }, edit, freshMicrophone = freshMicrophone)
    }

    /** Shared local admission for capture, explicit imports and archive restore. */
    private fun insertLocalRecord(
        wire: JSONObject, localOnlyAudio: Boolean = false, weChatImport: Boolean = false,
        storedExtra: JSONObject? = null, edit: TranscriptLineCorrection? = null, received: String? = null,
        freshMicrophone: Boolean = false, archiveState: PhoneArchiveState? = null, cutHub: String? = null,
    ): String? {
        val id = wire.getString("id")
        val source = wire.getString("source")
        val ref = wire.optionalString("source_ref")
        val parent = wire.optionalString("corrects")
        // Restore checks its original ID at admission. Fresh drafts mint a new ID and already checked their key.
        if (received != null && ref != null && hasTombstone("$source:$ref")) return null
        val body = wire.getString("body")
        val private = wire.getString("sensitivity") == "private"
        val context = wire.optJSONObject("context")
        val connection = syncConnection()
        val replay = !localOnlyAudio && !private && when (source) {
            Sources.AUDIO -> wire.getJSONObject("capture").getString("method") == "asr" && ref != null && body.isNotBlank()
            Sources.CORRECTION -> db.rawQuery("SELECT sync_replay FROM records WHERE id=?", arrayOf(requireNotNull(parent)))
                .use { it.moveToFirst() && it.getInt(0) == 1 }
            else -> false
        }
        fun epoch(value: String): Long = OffsetDateTime.parse(value).toInstant().toEpochMilli()
        val values = ContentValues().apply {
            put("id", id)
            put("source", source)
            put("ref", ref)
            put("title", wire.getString("title"))
            put("body", body)
            put("start", epoch(wire.getString("t_start")))
            put("end", wire.optionalString("t_end")?.let(::epoch))
            put("app", context?.optionalString("app"))
            put("chat", context?.optionalString("chat"))
            put("extra", storedExtra?.toString())
            put("sensitivity", wire.getString("sensitivity"))
            put("corrects", parent)
            put("redactions", wire.optInt("redactions"))
            put("wire", wire.toString())
            put("capture_scope", CHAT_AND_MICROPHONE_SCOPE)
            put("sync_replay", if (replay) 1 else 0)
            // Restoring private history cannot establish a relationship with a computer.
            put("sync_hub", cutHub ?: connection.liveDestination()?.hub?.takeUnless { private && archiveState != null })
            put("export_received", received)
        }
        fun insert() = db.insertWithOnConflict("main.records", null, values, SQLiteDatabase.CONFLICT_IGNORE)
        val textSince = connection?.optLong("textSyncSince") ?: 0L
        val enroll = freshMicrophone && source == Sources.AUDIO && parent == null && received == null &&
            replay && connection.liveDestination() != null && textSince > 0 && epoch(wire.getString("t_start")) >= textSince
        val row = if (localOnlyAudio || parent != null || enroll) transaction {
            if (edit != null) {
                val root = checkNotNull(parent)
                val record = get(root) ?: throw TranscriptLineConflict(null, null)
                requireLocalActivityRecords(setOf(root))
                val current = latestCorrection(root) ?: record
                val currentLine = current.body.split('\n').getOrNull(edit.lineIndex)
                val currentText = currentLine?.let(::editableTranscriptLine)?.text
                val currentSpeaker = currentLine?.let(::transcriptSpeaker)?.label
                if (current.id != edit.expectedRevisionId || currentText != edit.originalText ||
                    edit.originalSpeaker != null && currentSpeaker != null && currentSpeaker != edit.originalSpeaker) {
                    throw TranscriptLineConflict(current.id, currentText)
                }
                require(changedTranscriptLine(current.body, body, edit, Secrets.redact(current.body).text) != null)
            }
            insert().also {
                if (it != -1L && localOnlyAudio) setSyncState(id, "local", if (cutHub != null) "cut_receipt" else null)
                if (it != -1L && enroll) {
                    db.execSQL("INSERT INTO text_sync(root,slot) VALUES(?,?)", arrayOf(id, Ids.opaque()))
                }
                if (it != -1L && parent != null) {
                    val root = rootOf(parent)
                    deleteSummariesForRecord(root)
                    dirtyTextSync(root)
                    if (private) {
                        localActivities.removeFor(root)
                        markTextWithdrawal(root)
                    }
                }
            }
        } else insert()
        if (row == -1L) {
            // The archive reports existing IDs or natural keys as skipped, even when the IDs differ.
            if (received != null) return null
            return ref?.let {
                db.rawQuery("SELECT id FROM records WHERE source=? AND ref=?", arrayOf(source, it))
                    .use { c -> if (c.moveToFirst()) c.getString(0) else null }
            }
        }
        // Unbound records normally join the first computer paired later. A private
        // version restored from a different phone has no authorized computer.
        if (private && archiveState != null) setSyncState(id, "local")
        when (archiveState) {
            PhoneArchiveState.NORMAL, null -> Unit
            PhoneArchiveState.SUMMARY_EXCLUDED -> db.execSQL("INSERT OR IGNORE INTO summary_exclusions VALUES(?)", arrayOf(id))
            PhoneArchiveState.CORRECTION_CONFLICT -> db.execSQL("INSERT OR IGNORE INTO restored_edit_conflicts VALUES(?)", arrayOf(id))
        }
        if (archiveState == PhoneArchiveState.SUMMARY_EXCLUDED || archiveState == PhoneArchiveState.CORRECTION_CONFLICT ||
            private && parent != null
        ) exportRevision++
        if (private && parent != null || archiveState == PhoneArchiveState.SUMMARY_EXCLUDED) withdrawArchive()
        if (weChatImport) return id
        parent?.let(onTranscriptInvalidated)
        if (received == null) changes.value++
        val destination = connection.liveDestination()
        // Cloud restore commits an entire archive. A later private edit may suppress the
        // original, and a rollback must not leave a queued event in the in-memory journal.
        if (archiveState == null && !localOnlyAudio && source in Sources.UPLOADABLE && destination != null) {
            if (!private) withOperationJournal(destination) {
                if (uploadableWire(id, destination, connection?.optBoolean("replayLegacy") == true) != null) {
                    uploadQueued(id, audio = source == Sources.AUDIO)
                }
            }
            if (received == null) onSendableChange()
        }
        return id
    }

    @Synchronized internal fun restorePhoneRecord(record: JSONObject): Boolean =
        restoreArchiveRecord(record, null)

    // Each restore has its own set of discarded revisions. Their descendants can be suppressed
    // while replaying rows without writing tombstones or changing the receiver's deletion epoch.
    internal fun cloudRecordRestorer(): (PhoneArchiveRecord) -> Boolean {
        val withdrawn = mutableSetOf<String>()
        return { restoreCloudRecord(it, withdrawn) }
    }

    @Synchronized private fun restoreCloudRecord(archived: PhoneArchiveRecord, withdrawn: MutableSet<String>): Boolean {
        // The record, its local state and the rest of the archive commit together.
        check(db.inTransaction())
        val record = archived.record
        val id = record.getString("id")
        val reference = record.optionalString("source_ref")
        val parent = record.optionalString("corrects")
        val edit = TranscriptLineCorrection.read(record)
        val base = edit?.expectedRevisionId
        if (isRecordDeleted(id) || reference != null && hasTombstone(record.getString("source") + ":" + reference) ||
            listOfNotNull(parent, base).any { it in withdrawn || isRecordDeleted(it) }
        ) {
            withdrawn += id
            return false
        }
        if (archived.state != PhoneArchiveState.NORMAL && record.getString("device").startsWith("android-")) {
            val existing = wire(id)?.let(::JSONObject)
            if (existing != null) {
                // Older restore points may already have supplied the text. Only add restrictions
                // to that same local version, never replace it or remove a newer restriction.
                if (existing.getString("device") == prefs.device && syncState(id) != "remote" &&
                    existing.optionalString("source_ref") == reference && existing.optionalString("corrects") == parent &&
                    existing.getString("source") == record.getString("source") &&
                    existing.getString("body") == record.getString("body") &&
                    existing.getString("t_start") == record.getString("t_start") &&
                    TranscriptLineCorrection.read(existing) == edit
                ) when (archived.state) {
                    PhoneArchiveState.SUMMARY_EXCLUDED -> if (!carriesSummaryExclusion(id)) {
                        markSummaryExclusion(id, syncConnection())
                    }
                    PhoneArchiveState.CORRECTION_CONFLICT -> if (!restoredEditConflict(id)) {
                        db.execSQL("INSERT OR IGNORE INTO restored_edit_conflicts VALUES(?)", arrayOf(id))
                        val root = rootOf(id)
                        dirtyTextSync(root)
                        deleteSummariesForRecord(root)
                        onTranscriptInvalidated(root)
                    }
                    PhoneArchiveState.NORMAL -> Unit
                }
                return false
            }
        }
        return restoreArchiveRecord(record, archived.state)
    }

    private fun restoreArchiveRecord(record: JSONObject, state: PhoneArchiveState?): Boolean =
        admitPhoneArchiveRecord(record, exists = { wire(it) != null }, deleted = ::isRecordDeleted) { admitted ->
            val received = admitted.getString("t_received")
            val wire = JSONObject(admitted.toString()).apply {
                remove("t_received")
                // The restored copy belongs to this phone, so the existing pairing can upload it.
                put("device", prefs.device)
            }
            val storedExtra = wire.optJSONObject("context")?.optJSONObject("extra")
            insertLocalRecord(wire, storedExtra = storedExtra, received = received, archiveState = state) != null
        }

    @Synchronized internal fun phoneRestoreFinished() {
        changes.value++
        if (syncConnection().liveDestination() != null) onSendableChange()
    }

    internal data class ExportSnapshot(val lastRow: Long, val revision: Long, val cloud: Boolean)

    // This table is local to the SQLCipher vault. Only phoneExportRows goes into a backup.
    @Synchronized internal fun hasBackupProfile() = backupConfigured

    // A process can stop after committing a withdrawal but before WorkManager
    // persists its job. These phases already have tombstones and won't rewrite them.
    @Synchronized internal fun resumeBackupDeletions() {
        if (!backupConfigured && !archiveConfigured) return
        val phase = segmentJournal.status()?.phase
        if (hasPendingRemoteAudio() || phase == SegmentPhase.SWITCHED || phase == SegmentPhase.PURGING) {
            if (backupConfigured) onBackupDeletion()
            withdrawArchive()
        }
    }

    @Synchronized internal fun backupProfile(): JSONObject? =
        db.rawQuery("SELECT data FROM phone_backup WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) JSONObject(it.getString(0)) else null
        }

    @Synchronized internal fun saveBackupProfile(data: JSONObject?, catalog: PhoneLineCatalog? = null) {
        transaction {
            if (data == null) db.execSQL("DELETE FROM phone_backup WHERE slot=1")
            else db.execSQL("INSERT OR REPLACE INTO phone_backup VALUES(1,?)", arrayOf(data.toString()))
            retainPhoneLines(data, catalog)
        }
        backupConfigured = data != null
        backupChanges.value++
    }

    private fun retainPhoneLines(profile: JSONObject?, catalog: PhoneLineCatalog?) {
        if (profile == null || !profile.has("lineCatalog") || !profile.optBoolean("audio")) {
            db.execSQL("DELETE FROM phone_backup_lines")
        } else if (catalog != null) {
            check(catalog.digest == profile.getString("lineCatalog"))
            // One exact reference per record. A later backup can omit locally expired sound, but
            // never switch to an older version when its last confirmed point leaves the catalog.
            db.execSQL("DELETE FROM phone_backup_lines WHERE point NOT IN (SELECT value FROM json_each(?))",
                arrayOf(JSONArray(catalog.points).toString()))
        }
    }

    @Synchronized internal fun discardStagedPhoneLines() {
        db.execSQL("DELETE FROM phone_backup_lines WHERE pending=1")
    }

    @Synchronized internal fun stagePhoneLines(rows: List<SealedPhoneLines>) = transaction {
        for (row in rows) db.execSQL("INSERT INTO phone_backup_lines(root,pending,point,data) VALUES(?,1,?,?)",
            arrayOf(row.root, row.point, row.data))
    }

    // Restored rows are re-owned by this phone. They cannot prove possession of the original recording.
    @Synchronized internal fun hasBackupLineSource(clip: String, root: String): Boolean {
        val ref = audioSourceRef(clip)
        return hasPlayableAudioTranscript(clip, root) && !isRecordDeleted(root) && !hasTombstone("${Sources.AUDIO}:$ref") &&
            db.rawQuery("""SELECT body FROM records r WHERE id=? AND ref=? AND sensitivity='normal' AND
                corrects IS NULL AND export_received IS NULL AND NOT EXISTS (
                    SELECT 1 FROM sync_records s WHERE s.id=r.id AND s.state='remote')""",
                arrayOf(root, ref)).use { row ->
                row.moveToFirst() && participantAliases(root, row.getString(0)).values.none { it.private }
            }
    }

    @Synchronized internal fun backupLines(root: String): SealedPhoneLines? =
        db.rawQuery("SELECT point,data FROM phone_backup_lines WHERE root=? AND pending=0", arrayOf(root)).use {
            if (it.moveToFirst()) SealedPhoneLines(root, it.getString(0), it.getBlob(1)) else null
        }

    @Synchronized internal fun drivePlan(): DrivePlan? =
        db.rawQuery("SELECT data FROM phone_drive_backup WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) DrivePlan.read(JSONObject(it.getString(0))) else null
        }

    // The returned generation also lets the streaming writer check cancellation
    // at every chunk without opening the database or re-reading either key.
    @Synchronized internal fun replaceDrivePlan(expected: DrivePlan?, next: DrivePlan?): Long? {
        val current = drivePlan()
        if (current?.key != expected?.key || current?.target != expected?.target) return null
        if (next == null) {
            // Stop still applies if this same plan finished while the dialog was open.
            transaction {
                db.delete("phone_drive_backup", null, null)
                archives.revoke(forget = true)
            }
            archiveChanged(false)
        } else {
            if (current != expected || current?.enabled == false) return null
            if (current != null && (next.target != current.target || next.key != current.key)) return null
            val connection = syncConnection() ?: return null
            if (next.target != connection.driveTarget()) return null
            transaction {
                db.execSQL("INSERT OR REPLACE INTO phone_drive_backup VALUES(1,?)", arrayOf(next.localJson().toString()))
                if (!next.enabled) {
                    archives.revoke(forget = false)
                    ComputerBackup.withdrawJoin(connection)
                    writeSyncConnection(connection)
                }
            }
            if (!next.enabled) {
                archiveChanged(false)
                syncChanges.value++
            }
        }
        return ++driveChanges.value
    }

    private fun DrivePlan.archiveOwner() = hash(JSONArray().put(target.destination.hub)
        .put(target.destination.device).put(target.slot).put(key).toString())

    @Synchronized internal fun driveArchive(): ArchiveGrant? {
        val connection = syncConnection()
        val drive = drivePlan()?.takeIf { it.enabled && it.target == connection.driveTarget() } ?: return null
        return ArchiveGrant(drive, archives.read(drive.archiveOwner()), ComputerBackup.read(connection)?.join?.archiveSession)
    }

    private fun archiveChanged(enabled: Boolean, revoke: Boolean = true): Long {
        archiveConfigured = enabled
        if (revoke) onArchiveInvalidated(false)
        return ++archiveChanges.value
    }

    private fun withdrawArchive() {
        if (!archiveConfigured) return
        archives.withdraw()
        archiveChanges.value++
        onArchiveInvalidated(true)
    }

    // Unrelated daily attempts may finish concurrently. They do not change
    // this key, role or target, and cannot overwrite the archive's outcome.
    private fun currentArchive(expected: ArchiveGrant): ArchiveGrant? =
        driveArchive()?.takeIf {
            it.drive.target == expected.drive.target && it.drive.key == expected.drive.key && it.session == expected.session
        }

    @Synchronized internal fun replaceArchive(
        expected: ArchiveGrant, next: DriveArchivePlan, generation: Long? = null,
    ): Long? {
        if (generation != null && generation != archiveChanges.value) return null
        val current = currentArchive(expected) ?: return null
        val stopping = next.state == ArchiveState.STOPPED
        if (!stopping && (current.plan != expected.plan || current.session == null)) return null
        val saved = if (stopping) current.plan.copy(state = ArchiveState.STOPPED) else next
        archives.save(current.drive.archiveOwner(), saved)
        return archiveChanged(saved.enabled, revoke = !saved.enabled)
    }

    @Synchronized internal fun archiveLine(root: String) = archives.line(accessible(root))
    @Synchronized internal fun discardArchiveLines() = archives.discardStaged()
    @Synchronized internal fun stageArchiveLines(rows: List<SealedPhoneLines>) = transaction { archives.stage(rows) }

    @Synchronized internal fun hasArchiveLineSource(clip: String, root: String) =
        hasBackupLineSource(clip, root) && root !in summaryExclusions(listOf(root))

    @Synchronized internal fun completeDriveArchive(
        expected: ArchiveGrant, generation: Long, epoch: String, snapshot: ExportSnapshot,
        catalog: PhoneLineCatalog, receipt: String, at: Long, retained: Int?, revision: Long, audit: ArchiveAudit? = null,
    ) {
        verifyPhoneExport(snapshot)
        if (generation != archiveChanges.value || !expected.plan.enabled ||
            currentArchive(expected)?.plan != expected.plan || archiveEpoch() != epoch) throw PhoneArchiveChanged()
        transaction {
            archives.commit(catalog, receipt)
            archives.observe(hash("archive-recovery/" + expected.drive.key),
                ArchiveSelection(catalog.digest, epoch, revision, emptyList()))
            archives.save(expected.drive.archiveOwner(), expected.plan.published(at, epoch, catalog, retained, audit))
        }
        archiveChanged(true)
    }

    // Receipts are local to the encrypted vault, including the very first attempt
    // when there is no saved account. Nothing here is part of the exported history.
    internal val backupJournal = object : PhoneIndexJournal {
        override fun idsStartingWith(prefix: String) = synchronized(this@Vault) {
            db.rawQuery("SELECT id FROM phone_backup_pending WHERE instr(id,?)=1", arrayOf(prefix)).use {
                buildList { while (it.moveToNext()) add(it.getString(0)) }
            }
        }
        override fun read(id: String) = synchronized(this@Vault) {
            db.rawQuery("SELECT receipt FROM phone_backup_pending WHERE id=?", arrayOf(id)).use {
                if (it.moveToFirst()) it.getBlob(0) else null
            }
        }
        override fun remember(id: String, receipt: ByteArray) = synchronized(this@Vault) {
            db.execSQL("INSERT INTO phone_backup_pending VALUES(?,?)", arrayOf(id, receipt))
        }
        override fun forget(id: String) = synchronized(this@Vault) {
            db.execSQL("DELETE FROM phone_backup_pending WHERE id=?", arrayOf(id))
        }
    }

    // The receipt and success profile cross a crash boundary together. An expired
    // snapshot must not clear the receipt or resurrect a revoked last success time.
    @Synchronized internal fun completePhoneBackup(
        epoch: String, snapshot: ExportSnapshot, profile: JSONObject, receipt: String, catalog: PhoneLineCatalog? = null,
    ) {
        // A privacy edit (e.g. excluding a conversation) changes the export revision
        // without adding a tombstone. Check both while holding the lock through commit.
        verifyPhoneExport(snapshot)
        if (backupEpoch() != epoch) throw PhoneArchiveChanged()
        transaction {
            check(db.delete("phone_backup_pending", "id=?", arrayOf(receipt)) == 1)
            db.execSQL("INSERT OR REPLACE INTO phone_backup VALUES(1,?)", arrayOf(profile.toString()))
            retainPhoneLines(profile, catalog)
            // An identical point can be published again with a new time. Only this
            // publication's staged receipts may survive for that ID.
            catalog?.points?.firstOrNull()?.let {
                db.execSQL("DELETE FROM phone_backup_lines WHERE pending=0 AND point=?", arrayOf(it))
            }
            db.execSQL("UPDATE OR REPLACE phone_backup_lines SET pending=0 WHERE pending=1")
        }
        backupConfigured = true
        backupChanges.value++
    }

    @Synchronized internal fun backupEpoch(): String {
        if (fencedRecords.isNotEmpty() || segmentJournal.status() != null) throw PhoneArchiveChanged()
        val digest = MessageDigest.getInstance("SHA-256")
        // Stable across restarts and CLEANED -> ACKED. No deletion contents leave the phone.
        for (sql in listOf("SELECT hash FROM tombstones ORDER BY hash",
            "SELECT 'pending-audio:' || id FROM pending_remote_audio ORDER BY id",
            "SELECT op FROM segment_cut_ops WHERE phase IN ('CLEANED','ACKED') ORDER BY op")) {
            db.rawQuery(sql, emptyArray<String>()).use { rows ->
                while (rows.moveToNext()) digest.update((rows.getString(0) + "\n").toByteArray())
            }
        }
        return hash(prefs.device) + "." + java.util.Base64.getUrlEncoder().encodeToString(digest.digest())
    }

    // Keep the same device prefix as ordinary phone backups. Also fence
    // changes which can make old *public* text unsafe to restore, including a
    // private edit arriving from a computer and a summary withdrawal.
    @Synchronized internal fun archiveEpoch(): String {
        val epoch = backupEpoch()
        val digest = MessageDigest.getInstance("SHA-256")
        for (sql in listOf(
            "SELECT 'private:' || id FROM records WHERE corrects IS NOT NULL AND sensitivity='private' ORDER BY id",
            "SELECT 'private-alias:' || revision FROM conversation_participant_aliases WHERE private_scope=1 ORDER BY revision",
            "SELECT 'excluded:' || id FROM summary_exclusions ORDER BY id",
        )) db.rawQuery(sql, emptyArray<String>()).use { rows ->
            while (rows.moveToNext()) digest.update((rows.getString(0) + "\n").toByteArray())
        }
        return epoch + "." + java.util.Base64.getUrlEncoder().encodeToString(digest.digest())
    }

    @Synchronized internal fun archiveRecoveryEpoch(key: String, selection: ArchiveSelection): String {
        val local = archiveEpoch()
        if (hasPendingRemoteAudio() || pendingActivityAudio().isNotEmpty() || pendingExplicitAudio() != null)
            throw PhoneArchiveChanged()
        val namespace = hash("archive-recovery/" + key)
        val sameOwner = selection.epoch.substringBefore('.') == local.substringBefore('.')
        val restored = !sameOwner && archives.matchesImport(namespace, importBinding(selection, local))
        if (!restored && !archiveAllowsHistory(selection.epoch, local)) throw PhoneArchiveChanged()
        if (sameOwner) {
            drivePlan()?.takeIf { it.key == key }?.let { drive ->
                if (archives.read(drive.archiveOwner()).digest != selection.digest) throw PhoneArchiveChanged()
            }
        }
        archives.observe(namespace, selection)
        return if (restored) selection.epoch else local
    }

    // A foreign private correction is restored as a restriction on its root,
    // not as a copy of the remote correction. The two privacy sets legitimately
    // differ. Pin just this authenticated selection and resulting local state.
    private fun importBinding(selection: ArchiveSelection, local: String) =
        hash("archive-import/" + selection.digest + "/" + selection.revision + "/" + selection.epoch + "/" + local)

    @Synchronized internal fun restoreArchiveRecords(
        key: String, selection: ArchiveSelection, restore: () -> PhoneImportResult,
    ): PhoneImportResult = restoreCloudRecords {
        archiveRecoveryEpoch(key, selection)
        val before = archiveEpoch()
        val result = restore()
        val after = archiveEpoch()
        if (before.substringBeforeLast('.') != after.substringBeforeLast('.')) throw PhoneArchiveChanged()
        if (result.imported > 0 && before != after && before.substringBefore('.') != selection.epoch.substringBefore('.')) {
            archives.rememberImport(hash("archive-recovery/" + key), importBinding(selection, after))
        }
        result
    }

    @Synchronized internal fun restoreCloudRecords(restore: () -> PhoneImportResult): PhoneImportResult {
        if (fencedRecords.isNotEmpty() || segmentJournal.status() != null) throw PhoneArchiveChanged()
        val revision = exportRevision
        val result = transaction(restore)
        if (result.imported != 0 || exportRevision != revision) phoneRestoreFinished()
        return result
    }

    @Synchronized internal fun phoneExportSnapshot(cloud: Boolean = false): ExportSnapshot = db.also { check(fencedRecords.isEmpty()) }.rawQuery(
        "SELECT coalesce(max(rowid),0) FROM records", emptyArray<String>(),
    ).use { c -> c.moveToFirst(); ExportSnapshot(c.getLong(0), exportRevision, cloud) }

    @Synchronized internal fun verifyPhoneExport(snapshot: ExportSnapshot) {
        if (fencedRecords.isNotEmpty() || snapshot.revision != exportRevision ||
            snapshot.cloud && hasPendingRemoteAudio()) throw PhoneArchiveChanged()
    }

    private data class ExportPosition(val row: Long, val start: Long)
    private data class ExportItem(val position: ExportPosition, val value: PhoneExportRow)

    internal fun phoneExportRows(snapshot: ExportSnapshot, byDay: Boolean): Sequence<PhoneExportRow> = sequence {
        var after = ExportPosition(0, Long.MIN_VALUE)
        while (true) {
            val page = phoneExportPage(snapshot, after, byDay)
            if (page.isEmpty()) break
            for (item in page) yield(item.value)
            after = page.last().position
        }
    }

    @Synchronized private fun phoneExportPage(
        snapshot: ExportSnapshot, after: ExportPosition, byDay: Boolean,
    ): List<ExportItem> {
        verifyPhoneExport(snapshot)
        val position = if (byDay) "(r.start,r.rowid)>(?,?)" else "r.rowid>?"
        val order = if (byDay) "r.start,r.rowid" else "r.rowid"
        val args = if (byDay) listOf(after.start, after.row) else listOf(after.row)
        return db.rawQuery(
            """SELECT r.rowid,r.start,r.wire,r.export_received,r.id,r.source,r.ref,s.state,r.corrects
                FROM records r LEFT JOIN sync_records s ON s.id=r.id
                WHERE r.rowid<=? AND $position AND json_extract(r.wire,'$.device')=?
                ORDER BY $order LIMIT 8""",
            (listOf(snapshot.lastRow.toString()) + args.map(Long::toString) + prefs.device).toTypedArray(),
        ).use { c ->
            buildList {
                while (c.moveToNext()) {
                    val id = c.getString(4)
                    val source = c.getString(5)
                    val ref = c.getString(6)
                    val remote = c.getString(7) == "remote"
                    val parent = c.getString(8)
                    val deleted = isRecordDeleted(id) || ref != null && hasTombstone("$source:$ref")
                    val record = JSONObject(c.getString(2))
                    c.getString(3)?.let { record.put("t_received", it) }
                    val root = if (parent == null) id else rootOf(id)
                    val privateTree = db.rawQuery(
                        "$RECORD_VERSIONS SELECT 1 FROM tree t CROSS JOIN records r ON r.id=t.id WHERE r.sensitivity='private' LIMIT 1",
                        arrayOf(root),
                    ).use { it.moveToFirst() }
                    val summary = if (byDay && source == Sources.AUDIO && !remote && !deleted && !privateTree) {
                        phoneExportSummary(id)
                    } else null
                    val state = when {
                        !snapshot.cloud || byDay || remote || deleted -> PhoneArchiveState.NORMAL
                        source == Sources.AUDIO && parent == null && id in summaryExclusions(listOf(id)) -> PhoneArchiveState.SUMMARY_EXCLUDED
                        source == Sources.CORRECTION && hasRejectedLineBase(id) -> PhoneArchiveState.CORRECTION_CONFLICT
                        else -> PhoneArchiveState.NORMAL
                    }
                    add(ExportItem(ExportPosition(c.getLong(0), c.getLong(1)),
                        PhoneExportRow(record, remote, deleted, privateTree, summary, state)))
                }
            }
        }
    }

    private fun phoneExportSummary(root: String): ExportConversationSummary? {
        val id = db.rawQuery(
            "SELECT id FROM own_summaries WHERE json_extract(record_ids,'$[0]')=? ORDER BY start,id LIMIT 1",
            arrayOf(root),
        ).use { if (it.moveToFirst()) it.getString(0) else return null }
        val summary = currentOwnSummaries(summaryRows("own_summaries", "WHERE id=?", arrayOf(id))).singleOrNull()?.first
            ?: return null
        if (restrictedSummaryInputs(summary.recordIds, null).isNotEmpty()) return null
        return ExportConversationSummary(summary.title, summary.summary)
    }

    @Synchronized fun list(query: String = "", source: String? = null, limit: Int = 500, from: Long? = null, until: Long? = null): List<HistoryRecord> {
        val where = mutableListOf("1=1"); val args = mutableListOf<String>()
        if(query.isNotBlank()) { where += "(instr(lower(title),lower(?))>0 OR instr(lower(body),lower(?))>0)"; args += query; args += query }
        if(source != null) { where += "source=?"; args += source }
        if(from != null) { where += "start>=?"; args += from.toString() }
        if(until != null) { where += "start<?"; args += until.toString() }
        return db.rawQuery("SELECT id,source,title,body,start,end,app,sensitivity,corrects,redactions,chat,extra FROM records WHERE ${where.joinToString(" AND ")} ORDER BY start DESC,id DESC LIMIT ${limit.coerceAtLeast(1)}",args.toTypedArray()).use { cursor ->
            buildList { while(cursor.moveToNext()) add(cursor.historyRecord()) }
        }
    }
    @Synchronized fun get(id: String): HistoryRecord? = db.rawQuery("SELECT id,source,title,body,start,end,app,sensitivity,corrects,redactions,chat,extra FROM records WHERE id=?", arrayOf(accessible(id))).use { c ->
        if(!c.moveToFirst()) null else c.historyRecord()
    }

    /** Phone-recorded audio and its latest visible correction. Reading it never depends on a pairing or audio retention. */
    @Synchronized internal fun localConversationRecords(): List<Pair<HistoryRecord, HistoryRecord?>> =
        localConversationVersions(includeText = true)

    // The day index needs the original clock and both privacy flags. Keep
    // the transcripts out of the sort and cursor until the visible rows are known.
    @Synchronized internal fun localConversationHeaders(): List<Pair<HistoryRecord, HistoryRecord?>> =
        localConversationVersions(includeText = false)

    private fun localConversationVersions(includeText: Boolean): List<Pair<HistoryRecord, HistoryRecord?>> {
        val originals = mutableListOf<HistoryRecord>()
        val latest = mutableMapOf<String, HistoryRecord>()
        db.rawQuery(
            """WITH RECURSIVE versions(root, id) AS (
                 SELECT id,id FROM records WHERE source=? AND corrects IS NULL AND json_extract(wire,'$.device')=?
                   AND json_extract(wire,'$.capture.method')='asr'
                   AND NOT EXISTS (SELECT 1 FROM sync_records s WHERE s.id=records.id AND s.state='remote')
                 UNION ALL SELECT v.root,r.id FROM versions v JOIN records r ON r.corrects=v.id
               )
               SELECT r.id,r.source,r.title,${if (includeText) "r.body" else "''"},r.start,r.end,r.app,r.sensitivity,r.corrects,r.redactions,v.root,r.chat,r.extra
               FROM versions v JOIN records r ON r.id=v.id
               ORDER BY r.start DESC,r.id DESC""",
            arrayOf(Sources.AUDIO, prefs.device),
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val root = cursor.getString(10)
                if (cursor.getString(0) == root) originals += cursor.historyRecord()
                else if (root !in latest && !hasRejectedLineBase(cursor.getString(0))) latest[root] = cursor.historyRecord()
            }
        }
        return originals.map { it to latest[it.id] }
    }

    @Synchronized internal fun localConversationBodies(ids: Collection<String>): Map<String, String> {
        if (ids.isEmpty()) return emptyMap()
        ids.forEach { accessible(it) }
        return db.rawQuery(
            "SELECT r.id,r.body FROM json_each(?) i CROSS JOIN records r ON r.id=i.value",
            arrayOf(JSONArray(ids).toString()),
        ).use { cursor ->
            buildMap { while (cursor.moveToNext()) put(cursor.getString(0), cursor.getString(1)) }
        }
    }

    private fun Cursor.historyRecord(): HistoryRecord {
        val extra = getString(getColumnIndexOrThrow("extra"))?.let(::JSONObject)
        return HistoryRecord(
            getString(0), getString(1), getString(2), getString(3), getLong(4),
            if (isNull(5)) null else getLong(5), getString(6), getString(7), getString(8), getInt(9),
            chat = getString(getColumnIndexOrThrow("chat")),
            extra = extra?.let { json -> json.keys().asSequence().associateWith(json::get) }.orEmpty(),
        )
    }
    @Synchronized fun sources(): List<String> = db.rawQuery("SELECT DISTINCT source FROM records ORDER BY source", emptyArray<String>()).use { c ->
        buildList { while(c.moveToNext()) add(c.getString(0)) }
    }
    @Synchronized fun corrections(id: String, includeConflicted: Boolean = false): List<HistoryRecord> {
        val ids = mutableListOf(id)
        val result = mutableListOf<HistoryRecord>()
        var i = 0
        while(i < ids.size) {
            db.rawQuery("SELECT id FROM records WHERE corrects=? ORDER BY start,id", arrayOf(ids[i++])).use { c ->
                while(c.moveToNext()) if(c.getString(0) !in ids) {
                    val child = c.getString(0)
                    ids += child
                    // A version built on a refused one carries the refused text too, even before its own receipt.
                    if (includeConflicted || !hasRejectedLineBase(child)) get(child)?.let { result += it }
                }
            }
        }
        return result
    }
    /** The newest version in a record's correction chain, the one readers show. */
    @Synchronized fun latestCorrection(id: String): HistoryRecord? = corrections(id).maxWithOrNull(compareBy({ it.start }, { it.id }))

    @Synchronized internal fun isCurrentConversationRevision(root: String, revision: String): Boolean =
        get(root) != null && (latestCorrection(root)?.id ?: root) == revision

    // Release the Vault between batches so a large timeline cannot stall capture or foreground reads.
    internal fun localAndroidRecordIds(ids: Collection<String>): Set<String> =
        ids.asSequence().chunked(512).flatMapTo(mutableSetOf()) { batch ->
            synchronized(this) {
                batch.matching("SELECT r.id FROM json_each(?) i CROSS JOIN records r ON r.id=i.value WHERE r.source GLOB 'android.*'")
            }
        }

    @Synchronized internal fun unsettledPhoneRelisten(roots: Collection<String>): Set<String> =
        roots.matching("SELECT id FROM records WHERE id IN (SELECT value FROM json_each(?)) " +
            "AND id NOT IN (SELECT root FROM phone_relisten)")

    @Synchronized internal fun savePhoneRelisten(
        roots: Set<String>, lines: Map<String, Map<Int, String?>>, manual: Boolean = false,
    ): Boolean {
        var changed = false
        transaction {
            for (root in roots) {
                if (get(root)?.source != Sources.AUDIO) continue
                val edits = lines[root].orEmpty().takeIf { latestCorrection(root) == null }.orEmpty()
                if (manual && edits.isEmpty()) continue
                val batch = RelistenBatch(root, Ids.next(), if (manual) phoneRelistenLines(root) + edits else edits)
                val values = ContentValues().apply {
                    put("root", root)
                    put("batch", batch.id)
                    put("lines", batch.storedLines().toString())
                }
                // A new manual batch must sync again. Delivery acks are scoped to the previous batch ID.
                val conflict = if (manual) SQLiteDatabase.CONFLICT_REPLACE else SQLiteDatabase.CONFLICT_IGNORE
                val inserted = db.insertWithOnConflict("phone_relisten", null, values, conflict)
                changed = changed || (inserted != -1L && batch.lines.isNotEmpty())
            }
        }
        if (changed && syncConnection().liveDestination() != null) runCatching(onSendableChange)
        return changed
    }

    @Synchronized internal fun phoneRelistenLines(root: String): Map<Int, String?> {
        if (!PHONE_RELISTEN_ENABLED || latestCorrection(root) != null) return emptyMap()
        return db.rawQuery("SELECT lines FROM phone_relisten WHERE root=?", arrayOf(root)).use { row ->
            if (row.moveToFirst()) RelistenBatch.readLines(row.getString(0)) else emptyMap()
        }
    }

    @Synchronized internal fun pendingPhoneRelisten(destination: SyncDestination, limit: Int): List<Pair<RelistenBatch, String>> {
        if (!PHONE_RELISTEN_ENABLED || !isActive(destination)) return emptyList()
        return db.rawQuery("""SELECT r.id, p.batch, p.lines, r.body FROM phone_relisten p
            JOIN records r ON r.id=p.root JOIN record_deliveries d ON d.id=r.id
            WHERE d.hub=? AND d.device=? AND d.state='confirmed' AND r.sensitivity!='private' AND p.lines!='[]'
            AND (p.finished_hub IS NULL OR p.finished_hub!=d.hub OR p.finished_device!=d.device)
            ORDER BY p.batch""", arrayOf(destination.hub, destination.device)).use { row ->
            buildList {
                while (size < limit && row.moveToNext()) {
                    val root = row.getString(0)
                    if (latestCorrection(root) != null || privateVersionHubs(root).isNotEmpty()) continue
                    add(RelistenBatch(root, row.getString(1), RelistenBatch.readLines(row.getString(2))) to row.getString(3))
                }
            }
        }
    }

    @Synchronized internal fun finishPhoneRelistenDelivery(destination: SyncDestination, batch: RelistenBatch) {
        if (isActive(destination)) db.execSQL(
            "UPDATE phone_relisten SET finished_hub=?,finished_device=? WHERE root=? AND batch=?",
            arrayOf(destination.hub, destination.device, batch.root, batch.id),
        )
    }
    @Synchronized internal fun canCorrectConversationLine(root: String): Boolean =
        runCatching { requireLocalActivityRecords(setOf(root)) }.isSuccess

    @Synchronized internal fun previousConversationLines(root: String, current: HistoryRecord): Map<Int, String> =
        previousConversationEdits(root, current).texts

    /**
     * Walk back over consecutive, checked sentence edits. Text keeps the line before its latest edit; speaker keeps
     * the earliest one, listed only while the current label differs from it.
     */
    @Synchronized internal fun previousConversationEdits(root: String, current: HistoryRecord): PreviousTranscriptEdits {
        val texts = mutableMapOf<Int, String>()
        val speakers = mutableMapOf<Int, String>()
        var version = current
        val seen = mutableSetOf<String>()
        while (version.corrects == root && seen.add(version.id)) {
            val edit = lineCorrection(version.id) ?: break
            val previous = this@Vault.get(edit.expectedRevisionId)?.takeIf { rootOf(it.id) == root } ?: break
            if (previous.sensitivity == "private" && current.sensitivity != "private" ||
                storedLineReplacement(previous.body, version.body, edit) == null) break
            if (edit.originalSpeaker != null) speakers[edit.lineIndex] = canonicalSpeaker(edit.originalSpeaker)
            else if (edit.lineIndex !in texts) texts[edit.lineIndex] = edit.originalText
            version = previous
        }
        return PreviousTranscriptEdits(texts, currentSpeakerChanges(current.body, speakers))
    }

    @Synchronized internal fun conflictedConversationLines(root: String): Map<Int, RejectedConversationLine> = buildMap {
        if (!canCorrectConversationLine(root)) return@buildMap
        val destination = syncConnection().liveDestination()
        val seen = mutableSetOf<Int>()
        for (version in corrections(root, includeConflicted = true).sortedWith(compareByDescending<HistoryRecord> { it.start }.thenByDescending { it.id })) {
            if (syncState(version.id) == "remote") continue
            // A speaker change that lost to a newer version is simply chosen again; it leaves no draft.
            val edit = lineCorrection(version.id)?.takeIf { it.originalSpeaker == null } ?: continue
            if (!seen.add(edit.lineIndex)) continue
            // Its own refusal, or that of the version it was built on: then this text is offered again as well.
            val refused = rejectedLineBase(version.id) ?: continue
            val previous = this@Vault.get(edit.expectedRevisionId)
            val savedVersion = destination?.let { lineRejection(refused, it) }?.removePrefix(LINE_CORRECTION_CONFLICT)
            // The computer's text in a refusal is that of the refused edit's line. For an edit of another line built on
            // it, only the computer's version is known; its line shows as syncing until that version arrives.
            val sameLine = refused == version.id || lineCorrection(refused)?.lineIndex == edit.lineIndex
            val conflict = savedVersion?.takeIf { it.startsWith("|") }?.let {
                lineConflictHeads[refused]?.let { head -> if (sameLine) head else TranscriptLineConflict(head.revisionId, null) }
                    ?: TranscriptLineConflict(it.drop(1).ifEmpty { null }, null)
            }
            // A version the computer deleted before it arrived never will; the draft then works from what is current.
            val awaiting = conflict?.takeIf {
                it.revisionId == null || this@Vault.get(it.revisionId) == null && !isRecordDeleted(it.revisionId)
            }
            val replacement = if (previous != null) storedLineReplacement(previous.body, version.body, edit)
                else if (restoredEditConflict(version.id)) {
                    // A correction from the old computer need not be part of this phone's archive.
                    version.body.lineSequence().elementAtOrNull(edit.lineIndex)?.let { validLineText(editableTranscriptLine(it).text) }
                } else null
            replacement?.let { put(edit.lineIndex, RejectedConversationLine(it, awaiting)) }
        }
    }

    private fun storedLineReplacement(before: String, after: String, edit: TranscriptLineCorrection): String? =
        changedTranscriptLine(before, after, edit)
            ?: changedTranscriptLine(before, after, edit, Secrets.redact(before).text)

    private fun lineCorrection(id: String) = wire(id)?.let { TranscriptLineCorrection.read(JSONObject(it)) }

    private fun lineRejection(id: String, destination: SyncDestination? = null): String? {
        val args = listOf(id, "$LINE_CORRECTION_CONFLICT%")
        val scope = if (destination == null) "" else " AND hub=? AND device=?"
        return db.rawQuery("SELECT reason FROM record_deliveries WHERE id=? AND state='rejected' AND reason LIKE ?$scope LIMIT 1",
            (args + listOfNotNull(destination?.hub, destination?.device)).toTypedArray()).use {
            if (it.moveToFirst()) it.getString(0) else null
        }
    }

    private fun restoredEditConflict(id: String): Boolean =
        db.rawQuery("SELECT 1 FROM restored_edit_conflicts WHERE id=?", arrayOf(id)).use { it.moveToFirst() }

    private fun rejectedLineBase(id: String): String? = rejectedEditBase(id, { version ->
        wire(version)?.let(::JSONObject)?.let { record ->
            TranscriptLineCorrection.read(record)?.expectedRevisionId ?: record.optionalString("corrects")
        }
    }, { lineRejection(it) != null || restoredEditConflict(it) })

    private fun hasRejectedLineBase(id: String): Boolean = rejectedLineBase(id) != null
    @Synchronized fun count(): Long = db.rawQuery("SELECT count(*) FROM records", emptyArray<String>()).use { it.moveToFirst(); it.getLong(0) }
    @Synchronized fun wire(id: String): String? = db.rawQuery("SELECT wire FROM records WHERE id=?", arrayOf(id)).use { if(it.moveToFirst()) it.getString(0) else null }
    /** Wire payload for sync. Raw local records remain available through list/get/wire. */
    @Synchronized fun uploadableWire(id: String): String? = uploadableWire(accessible(id), null, false)

    private fun uploadableWire(id: String, destination: SyncDestination?, replayLegacy: Boolean): String? {
        var current: String? = id
        val seen = mutableSetOf<String>()
        val fromOtherHubs = mutableListOf<String>()
        while (current != null) {
            if (!seen.add(current) || hasTombstone("id:" + current)) return null
            val state = syncState(current)
            if (state == "remote" || state == "local") return null
            val (source, parent, scope) = db.rawQuery(
                // This walk already follows every correction to its root. Use one indexed lookup
                // per ancestor instead of expanding every pending recording for each relay retry.
                """SELECT source,corrects,capture_scope,sync_hub,sync_replay,
                          EXISTS(SELECT 1 FROM pending_remote_audio p WHERE p.id=records.id)
                   FROM records WHERE id=? AND json_extract(wire,'$.device')=?""",
                arrayOf(current, prefs.device),
            ).use { c ->
                if (!c.moveToFirst()) return null
                if (destination != null) {
                    if (c.getInt(5) != 0) return null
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
            if (source == Sources.CORRECTION && hasRejectedLineBase(current)) return null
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
        "$RECORD_VERSIONS SELECT DISTINCT r.sync_hub FROM tree t CROSS JOIN records r ON r.id=t.id WHERE r.sensitivity='private'",
        arrayOf(root),
    ).use { c -> buildSet { while (c.moveToNext()) add(c.getString(0)) } }

    private fun hubReceivedEditParent(hub: String, id: String): Boolean = db.rawQuery(
        """SELECT 1 FROM records edit JOIN record_deliveries parent ON parent.id=edit.corrects AND parent.hub=edit.sync_hub
           WHERE edit.id=? AND edit.sync_hub=? AND parent.state='confirmed'""",
        arrayOf(id, hub),
    ).use { it.moveToFirst() }

    @Synchronized fun delete(id: String): Int = deleteRecords(listOf(id)).first

    /** Schedule removal from reading state as soon as the write commits, before VACUUM can block readers.
     * The callback runs under the vault monitor. Cache I/O must wait until this method returns. */
    @Synchronized internal fun deleteAndNotify(review: ReviewedRecordDeletion, onCommitted: (Set<String>) -> Unit): Int? {
        val (id, source, expected) = review
        val connection = syncConnection()
        val destination = connection.liveDestination()
        val legacyPairing = connection?.optBoolean("replayLegacy") == false
        val (root, result) = transaction {
            // Delivery can start while the confirmation waits for the audio worker.
            if (get(id)?.source != source || deletionImpact(setOf(id)) != expected) return@transaction null
            val root = rootOf(id)
            val removed = if (source == Sources.AUDIO) {
                // Legacy transcripts may only have a record ID, with no source reference.
                deleteAndQueueAudio(mapOf(id to localAudioDeletion(id).sourceRef), destination, legacyPairing)
            } else deleteTrees(listOf(id), destination, legacyPairing)
            root to removed
        } ?: return null
        publishRecordDeletion(result, destination) { removed -> onCommitted(removed + root) }
        return result.first
    }

    /** Use the same revision graph and delivery rules as the write, including legacy pairings and cuts. */
    @Synchronized internal fun deletionImpact(ids: Set<String>): DeletionImpact {
        val corrections = correctionsOf(ids)
        val connection = syncConnection()
        val computer = connection.liveDestination()?.takeIf { destination ->
            (ids + corrections).any { requestsDeletion(it, destination, connection?.optBoolean("replayLegacy") == false) }
        }
        return DeletionImpact(corrections, computer)
    }

    private fun requestsDeletion(id: String, destination: SyncDestination, legacyPairing: Boolean): Boolean {
        val delivery = hubDeliveryState(destination.hub, id)
        // The existing pairing can still ask the computer to delete its own IDs from before delivery tracking.
        val legacy = legacyPairing && delivery == null && syncState(id) != "rejected" && uploadableWire(id) != null
        return delivery == "sending" || delivery == "confirmed" || legacy || installedCutOn(destination.hub, id)
    }

    @Synchronized internal fun localActivityDescriptions(): List<LocalActivityDescription> = db.let { localActivities.read() }

    @Synchronized internal fun saveLocalActivityDescription(ids: Set<String>, description: String) {
        transaction {
            requireLocalActivityRecords(ids)
            localActivities.save(ids, description)
        }
        changes.value++
    }

    /** Atomically withdraws the text, its derivatives, and saves the exact PCM erasure work. */
    @Synchronized internal fun deleteLocalActivityRecords(ids: Set<String>): Set<String> {
        val connection = syncConnection()
        val destination = connection.liveDestination()
        val legacyPairing = connection?.optBoolean("replayLegacy") == false
        val removed = transaction {
            deleteAndQueueAudio(requireLocalActivityRecords(ids), destination, legacyPairing).second
        }
        publishDeletion(changes, onSendableChange.takeIf { destination != null })
        return removed
    }

    /** Runs in the caller's transaction. Never unlink a recording before its text deletion commits. */
    private fun deleteAndQueueAudio(
        sources: Map<String, String?>, destination: SyncDestination?, legacyPairing: Boolean,
    ): Pair<Int, Set<String>> {
        val fragments = audioFragmentClips().filterKeys { it in sources }
        for ((id, ref) in sources) {
            db.execSQL("INSERT INTO pending_activity_audio VALUES(?,?)", arrayOf(id, ref))
        }
        val removed = deleteTrees(sources.keys, destination, legacyPairing)
        // The records trigger retired the links. Keep them with the queued work until PCM commits.
        for ((root, clip) in fragments) {
            if (clip != null) db.execSQL("INSERT INTO segment_cut_refs VALUES(?,?)", arrayOf(root, clip))
        }
        return removed
    }

    @Synchronized internal fun pendingActivityAudio(): List<AudioRecordDeletion> =
        db.rawQuery("SELECT id,ref FROM pending_activity_audio", emptyArray<String>()).use { cursor ->
            buildList { while (cursor.moveToNext()) add(AudioRecordDeletion(cursor.getString(0), cursor.getString(1))) }
        }

    @Synchronized internal fun finishActivityAudioDeletion(ids: Set<String>) {
        val args = arrayOf(JSONArray(ids).toString())
        val selected = "id IN (SELECT value FROM json_each(?))"
        transaction {
            db.delete("segment_cut_refs", "root IN (SELECT id FROM pending_activity_audio WHERE $selected)", args)
            db.delete("pending_activity_audio", selected, args)
        }
    }

    private fun localAudioSources(ids: Collection<String>): Map<String, String?> =
        db.rawQuery(LOCAL_ACTIVITY_RECORDS, arrayOf(JSONArray(ids).toString(), Sources.AUDIO, prefs.device))
            .use { cursor -> buildMap { while (cursor.moveToNext()) put(cursor.getString(0), cursor.getString(1)) } }

    private fun requireLocalActivityRecords(ids: Set<String>): Map<String, String?> {
        require(ids.isNotEmpty())
        val records = localAudioSources(ids)
        check(records.keys == ids && deletedRecordIds(ids).isEmpty())
        return records
    }

    @androidx.annotation.VisibleForTesting
    @Synchronized internal fun localActivityRecordsPlan(): List<String> =
        db.rawQuery("EXPLAIN QUERY PLAN $LOCAL_ACTIVITY_RECORDS", arrayOf("[\"probe\"]", Sources.AUDIO, prefs.device)).use { c ->
            buildList { while (c.moveToNext()) add(c.getString(c.getColumnIndexOrThrow("detail"))) }
        }

    /** Select published recordings once. The audio lock prevents backfill until the tombstones are saved. */
    internal fun deleteRecordings(from: Long, until: Long,
        eraseAudio: (ids: Set<String>, matchRef: (String) -> Boolean) -> Unit): Set<String> {
        val ids = linkedSetOf<String>()
        val refs = hashSetOf<String>()
        synchronized(this) {
            // The temporary records view and the audio index both hide a prepared run. An empty
            // selection is not success when the requested period includes any of those files.
            check(cleanupFence?.overlaps(from, until) != true) { "Audio replacement pending" }
            db.rawQuery("SELECT id,ref FROM records WHERE source=? AND start<? AND coalesce(end,start)>CAST(? AS INTEGER)",
                arrayOf(Sources.AUDIO, until.toString(), from.toString())).use { c ->
                while (c.moveToNext()) {
                    ids.add(c.getString(0))
                    if (!c.isNull(1)) refs.add(c.getString(1))
                }
            }
        }
        // History can be committed one crash before the clip learns its record ID. Use the same snapshot for both.
        // Release the Vault monitor before PCM writes, even for a window with only unpublished audio.
        eraseAudio(ids) { clip -> refs.isNotEmpty() && audioSourceRef(clip) in refs }
        if (ids.isEmpty()) return emptySet()
        return synchronized(this) { deleteRecords(ids.toList()).second }
    }

    private fun deleteRecords(ids: List<String>): Pair<Int, Set<String>> {
        val connection = syncConnection()
        val destination = connection.liveDestination()
        val legacyPairing = connection?.optBoolean("replayLegacy") == false
        val result = transaction { deleteTrees(ids, destination, legacyPairing) }
        publishRecordDeletion(result, destination) {}
        return result
    }

    private fun publishRecordDeletion(
        result: Pair<Int, Set<String>>, destination: SyncDestination?, onCommitted: (Set<String>) -> Unit,
    ) {
        publishDeletion(changes, onSendableChange.takeIf { destination != null && result.first != 0 },
            withdraw = { onCommitted(result.second) }) {
            db.execSQL("VACUUM")
        }
    }

    private fun deleteTrees(
        roots: Collection<String>, destination: SyncDestination?, legacyPairing: Boolean,
    ): Pair<Int, Set<String>> {
        val targets = deletionTargets(roots)
        val removed = mutableSetOf<String>()
        val count = roots.sumOf { root ->
            // A prior root may have reached a shared descendant. Only repeat the old tombstone operation for the root.
            val remaining = targets.getValue(root).filter { removed.add(it) || it == root }
            deleteTree(root, destination, legacyPairing, remaining)
        }
        return count to removed
    }

    private fun deletionTargets(roots: Collection<String>): Map<String, List<String>> = db.rawQuery(
        RECORD_DELETION_TARGETS, arrayOf(JSONArray(roots).toString()),
    ).use { c ->
        buildMap<String, MutableList<String>> {
            while (c.moveToNext()) getOrPut(c.getString(0), ::mutableListOf).add(c.getString(1))
        }
    }

    private fun deleteTree(
        id: String, destination: SyncDestination?, legacyPairing: Boolean = false,
        ids: List<String> = deletionTargets(listOf(id)).getValue(id),
    ): Int {
        // The cut hides the whole run in the audio store, even if some of its records remain
        // visible in History. A manual deletion must not drop the last link to a hidden file.
        if (segmentWriter == null && cleanupFence != null) {
            check(!heldAudioRecord(id)) { "Audio replacement pending" }
        }
        exportRevision++
        // Deleting a correction changes the root's effective text too. Resolve it while all links still exist.
        val root = rootOf(id)
        val aliasScope = get(root)?.takeIf { it.source == Sources.AUDIO }?.let { participantScope(root) }
        if (root == id) {
            markTextWithdrawal(root)
            localActivities.removeFor(id)
            removeSharedWrites(setOf(id))
        }
        if (root != id) {
            dirtyTextSync(root)
            deleteSummariesForRecord(root)
            onTranscriptInvalidated(root)
        }
        // This computer may hold what the phone sent it, including writes awaiting a reply and copies sent under an
        // earlier pairing with it. The computer decides which of those this pairing may delete (docs/contracts.md 6.6).
        if (destination != null) for (target in ids) {
            if (requestsDeletion(target, destination, legacyPairing)) {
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
            db.delete("pending_remote_audio", "id=?", arrayOf(target))
            db.delete("sync_records", "id=?", arrayOf(target))
            db.delete("record_deliveries", "id=?", arrayOf(target))
            lineConflictHeads.remove(target)
            db.delete("summary_exclusions", "id=?", arrayOf(target))
            if (destination == null) db.delete("sync_deletes", "id=?", arrayOf(target))
            // A summary of a conversation that lost a record is wrong now; the phone rewrites it from what is left.
            deleteSummariesForRecord(target)
            count += db.delete("main.records", "id=?", arrayOf(accessible(target)))
        }
        if (aliasScope != null) for (participant in conversationAliases.forScope(aliasScope).keys) {
            if (aliasRoots(aliasScope).none { (_, version) -> aliasLine(version.body, participant) >= 0 }) {
                conversationAliases.remove(aliasScope, participant)
            }
        }
        return count
    }

    private fun rootOf(id: String): String {
        var current = id
        val seen = mutableSetOf<String>()
        while (seen.add(current)) {
            current = db.rawQuery("SELECT corrects FROM records WHERE id=?", arrayOf(current)).use {
                if (it.moveToFirst() && !it.isNull(0)) it.getString(0) else null
            } ?: return current
        }
        return current
    }

    /** Remove the previous shapes of a growing or split conversation in the same write as its replacement. */
    private fun deleteOverlappingSummaries(roots: List<String>) {
        if (roots.size == 1) return deleteOwnSummariesForRecord(roots.single())
        val overlaps = roots.matching(
            """SELECT s.id FROM own_summaries s WHERE EXISTS (
                 SELECT 1 FROM json_each(s.record_ids) r WHERE r.value IN (SELECT value FROM json_each(?))
               )""")
        if (overlaps.isEmpty()) return
        val args = arrayOf(JSONArray(overlaps).toString())
        db.execSQL("DELETE FROM summary_deliveries WHERE id IN (SELECT value FROM json_each(?))", args)
        db.execSQL("DELETE FROM own_summaries WHERE id IN (SELECT value FROM json_each(?))", args)
    }

    private fun deleteOwnSummariesForRecord(id: String) {
        val token = "\"$id\""
        db.execSQL("DELETE FROM summary_deliveries WHERE id IN (SELECT id FROM own_summaries WHERE instr(record_ids,?)>0)", arrayOf(token))
        db.execSQL("DELETE FROM own_summaries WHERE instr(record_ids,?)>0", arrayOf(token))
    }

    private fun deleteSummariesForRecord(id: String) {
        exportRevision++
        deleteOwnSummariesForRecord(id)
        db.execSQL("DELETE FROM mac_summaries WHERE instr(record_ids,?)>0", arrayOf("\"$id\""))
    }

    internal fun audioSourceRef(clipId: String): String = hash(prefs.device + ":" + Sources.AUDIO + ":audio:" + clipId)

    private fun installedCutOn(hub: String, id: String): Boolean {
        // Old recovery wrote the then-current pairing into sync_hub. Only an explicit
        // receipt makes that field authoritative. Older cuts need both the private
        // installation link and a unique completed operation for the same recording.
        val scene = db.rawQuery(
            """SELECT s.reason,r.sync_hub,json_extract(r.wire,'$.context.extra.conversation_scene_id')
               FROM sync_records s JOIN records r USING(id)
               WHERE s.id=? AND s.state='local' AND (s.reason='cut_receipt' OR
                 (s.reason IS NULL AND r.source=? AND r.sensitivity<>'private' AND r.corrects IS NULL
                  AND r.sync_replay=0 AND json_extract(r.wire,'$.device')=?
                  AND EXISTS (SELECT 1 FROM segment_cut_refs c WHERE c.root=r.id)))""",
            arrayOf(id, Sources.AUDIO, prefs.device),
        ).use { row ->
            if (!row.moveToFirst()) return false
            if (row.getString(0) == "cut_receipt") return row.getString(1) == hub
            row.getString(2) ?: return false
        }
        return segmentJournal.soleCompletedHub(scene) == hub
    }

    @Synchronized internal fun pendingAudioCut() = cleanupFence

    /** A lost acknowledgement can replay a purge after restart or re-pairing. Pin the first
     * phone time before removing any samples. A fast computer must never extend its cutoff. */
    private fun pinAudioPurge(hub: String, requested: Long, now: Long, uncertain: Boolean): AudioPurge {
        db.execSQL("INSERT OR IGNORE INTO audio_purge_receipts(hub,requested,received,uncertain) VALUES(?,?,?,?)",
            arrayOf<Any>(hub, requested, now, if (uncertain) 1 else 0))
        return db.rawQuery("SELECT received,uncertain FROM audio_purge_receipts WHERE hub=? AND requested=?",
            arrayOf(hub, requested.toString())).use {
            check(it.moveToFirst())
            AudioPurge(requested, it.getLong(0), uncertain = it.getInt(1) != 0)
        }
    }

    // An audio.sync cleanup only concerns raw sound. Never treat it as a text
    // deletion, a cloud revocation, or authority to erase anything on startup.
    // Keep the largest outstanding cutoff in the empty slot (wire refs cannot be blank).
    @Synchronized internal fun receiveExplicitAudio(
        hub: String, requested: Long?, refs: Set<String>, now: Long = System.currentTimeMillis(),
        poll: AudioPoll = AudioPoll.LIVE,
    ): AudioPurge? {
        // Only a reply to a new poll establishes what the computer still requires.
        // A replay from an older poll must neither retire this guard nor advance a cutoff.
        val guarded = poll == AudioPoll.LIVE && db.rawQuery(
            "SELECT 1 FROM legacy_audio_hubs WHERE hub=? AND checked=0", arrayOf(hub)
        ).use { it.moveToFirst() }
        if (!guarded && requested == null && refs.isEmpty()) return null
        // Pin the first phone time and fence new audio exports in the same commit.
        // A relay reply may be the last contact with this computer for a while.
        var changed = false
        val purge = transaction {
            val pinned = requested?.let { pinAudioPurge(hub, it, now, guarded || poll != AudioPoll.LIVE) }
            if (guarded) db.execSQL("UPDATE legacy_audio_hubs SET checked=1 WHERE hub=?", arrayOf(hub))
            val before = pinned?.verifyBefore
            if (before != null) {
                db.execSQL("""INSERT INTO pending_explicit_audio(ref,cutoff) VALUES('',?)
                    ON CONFLICT(ref) DO UPDATE SET cutoff=excluded.cutoff WHERE cutoff<excluded.cutoff""", arrayOf(before))
                changed = lastStatementChanged()
            }
            if (refs.isNotEmpty()) {
                db.execSQL("""INSERT OR IGNORE INTO pending_explicit_audio(ref)
                    SELECT value FROM json_each(?) WHERE value<>''""", arrayOf(JSONArray(refs.toList()).toString()))
                changed = lastStatementChanged() || changed
            }
            pinned
        }
        if (changed) {
            // Also reject an export already waiting for a cloud reply, under the
            // same lock that commits its publication receipt.
            exportRevision++
            changes.value++
        }
        return purge
    }

    private fun lastStatementChanged() =
        db.rawQuery("SELECT changes()", emptyArray<String>()).use { it.moveToFirst() && it.getInt(0) > 0 }

    @Synchronized internal fun finishExplicitAudio(before: Long?, refs: Set<String>) {
        if (before == null && refs.isEmpty()) return
        transaction {
            if (before != null) db.delete("pending_explicit_audio", "ref='' AND cutoff<=?", arrayOf(before.toString()))
            if (refs.isNotEmpty()) db.delete("pending_explicit_audio", "ref<>'' AND ref IN (SELECT value FROM json_each(?))",
                arrayOf(JSONArray(refs.toList()).toString()))
        }
        changes.value++
    }

    /** Explain a live backup hold without showing a stale, already resolved request. */
    @Synchronized internal fun legacyPurgeBefore(): Long? =
        db.rawQuery("""SELECT p.cutoff FROM pending_explicit_audio p JOIN audio_purge_receipts r
            ON p.ref='' AND min(r.requested,r.received)=p.cutoff
            WHERE r.uncertain=1 LIMIT 1""", emptyArray<String>()).use {
            if (it.moveToFirst()) it.getLong(0) else null
        }

    @Synchronized internal fun pendingExplicitAudio(): ExplicitAudioHold? =
        db.rawQuery("SELECT ref,cutoff FROM pending_explicit_audio", emptyArray<String>()).use { rows ->
            if (!rows.moveToFirst()) return null
            var before: Long? = null
            val refs = mutableSetOf<String>()
            do {
                val ref = rows.getString(0)
                if (ref.isEmpty()) before = rows.getLong(1) else refs.add(ref)
            } while (rows.moveToNext())
            ExplicitAudioHold(before, refs)
        }

    /** Physical ownership only. Older versions removed the link before the queued erasure finished. */
    @Synchronized internal fun audioFragmentClips(): Map<String, String?> =
        db.rawQuery("""SELECT root,clip FROM segment_cut_refs
            UNION ALL SELECT id,NULL FROM pending_activity_audio p WHERE ref GLOB 'cut-*'
              AND NOT EXISTS (SELECT 1 FROM segment_cut_refs WHERE root=p.id)""", emptyArray<String>()).use { rows ->
            buildMap { while (rows.moveToNext()) put(rows.getString(0), if (rows.isNull(1)) null else rows.getString(1)) }
        }

    private fun heldAudioRecord(id: String): Boolean {
        val pending = cleanupFence ?: return false
        if (id in pending.recordIds) return true
        return db.rawQuery("SELECT ref FROM records WHERE id=? AND source=?", arrayOf(id, Sources.AUDIO)).use {
            it.moveToFirst() && !it.isNull(0) && pending.holds(it.getString(0))
        }
    }

    /** A local activity can have committed its tombstones while the PCM erasure is still queued. */
    @Synchronized internal fun erasedAudioRef(ref: String): Boolean =
        hasTombstone("${Sources.AUDIO}:$ref") && db.rawQuery(
            "SELECT 1 FROM pending_activity_audio WHERE ref=? LIMIT 1", arrayOf(ref),
        ).use { !it.moveToFirst() }

    @Synchronized internal fun awaitingAudioCut(destination: SyncDestination, change: RecordChange.Delete): Boolean =
        cleanupFence?.defers(destination.hub, change.id, change.ref) { id, ref ->
            isRecordDeleted(id) && hasTombstone("${Sources.AUDIO}:$ref") ||
                db.rawQuery("SELECT 1 FROM records WHERE id=? AND source=? AND ref=?",
                    arrayOf(id, Sources.AUDIO, ref)).use { it.moveToFirst() }
        } == true || change.ref == null && heldAudioRecord(change.id)

    /** A cut retires the original source. The fragment links survive even after local PCM metadata expires. */
    @Synchronized internal fun currentAudioCleanupRefs(refs: Set<String>): Set<String> {
        if (refs.isEmpty()) return refs
        val current = refs.toMutableSet()
        db.rawQuery("SELECT DISTINCT clip FROM segment_cut_refs", emptyArray<String>()).use { rows ->
            while (current.isNotEmpty() && rows.moveToNext()) current.remove(audioSourceRef(rows.getString(0)))
        }
        return current
    }

    /** The publication can be durable here before the audio index learns its record ID. */
    @Synchronized internal fun localAudioDeletion(id: String): AudioRecordDeletion {
        check(!heldAudioRecord(id)) { "Audio replacement pending" }
        return AudioRecordDeletion(id, localAudioSources(listOf(id))[id])
    }

    /** An ordinary delete still identifies its record, even when the old physical ref is retired. */
    @Synchronized internal fun audioDeletionsFor(page: List<RecordChange>): List<AudioRecordDeletion> {
        val deletes = page.filterIsInstance<RecordChange.Delete>().filter { it.source == Sources.AUDIO || it.source == null }
        if (deletes.isEmpty()) return emptyList()
        val local = localAudioSources(deletes.map { it.id })
        val requests = deletes.filter { it.source == Sources.AUDIO || it.id in local }
            .map { AudioRecordDeletion(it.id, local[it.id] ?: it.ref) }
        val current = currentAudioCleanupRefs(requests.mapNotNullTo(mutableSetOf()) { it.sourceRef })
        return requests.map { it.copy(sourceRef = it.sourceRef?.takeIf(current::contains)) }
    }

    /** Retire temporary copies and fence normal uploads before the next mailbox retry.
     * Only IDs that still exist on this phone need durable protection. A provisional
     * cut remains recoverable and is handled by the cut journal, never by this path. */
    @Synchronized internal fun prepareAudioDeletions(destination: SyncDestination, deletes: List<RecordChange.Delete>): Set<String> {
        check(isActive(destination))
        val candidates = deletes.filterNot { awaitingAudioCut(destination, it) }
        val waiting = audioDeletionsFor(candidates).mapTo(linkedSetOf()) { it.id }
        // Older peers omit the source even when the phone has already removed the record.
        val echoes = candidates.filter { it.source == null }.mapTo(hashSetOf()) { it.id }
        if (echoes.isNotEmpty()) pendingActivityAudio().filter { it.id in echoes }.mapTo(waiting) { it.id }
        if (waiting.isNotEmpty()) {
            val newlyHeld = transaction {
                waiting.forEach(::markTextWithdrawal)
                db.execSQL("""INSERT OR IGNORE INTO pending_remote_audio(id)
                    SELECT r.id FROM json_each(?) i JOIN records r ON r.id=i.value WHERE r.source=?""",
                    arrayOf(JSONArray(waiting.toList()).toString(), Sources.AUDIO))
                lastStatementChanged()
            }
            if (newlyHeld) {
                changes.value++
                withdrawArchive()
                if (backupConfigured) onBackupDeletion()
            }
        }
        return waiting
    }

    @Synchronized internal fun hasPendingRemoteAudio() =
        db.rawQuery("SELECT 1 FROM pending_remote_audio LIMIT 1", emptyArray<String>()).use { it.moveToFirst() }

    // A crash loses the in-memory read position. The mailbox may retry writes, including new
    // revisions of an old recording, before replaying the page that finishes the erasure.
    @Synchronized internal fun pendingAudioWithdrawals(): Set<String> {
        val roots = db.rawQuery("SELECT id FROM pending_remote_audio", emptyArray<String>()).use { c ->
            buildSet { while (c.moveToNext()) add(c.getString(0)) }
        }
        return if (roots.isEmpty()) roots else roots + correctionsOf(roots)
    }

    /** Inspect recording identities without reading their text. */
    @Synchronized internal fun audioRecordRefs(): Map<String, String?> =
        db.rawQuery("SELECT id,ref FROM records WHERE source=?", arrayOf(Sources.AUDIO)).use { c ->
            buildMap { while (c.moveToNext()) put(c.getString(0), c.getString(1)) }
        }

    /** Publication must be present in this phone's encrypted History, independently of the audio ledger. */
    @Synchronized internal fun hasLocalAudioTranscript(clipId: String, recordId: String): Boolean =
        db.rawQuery("""SELECT body,wire FROM records WHERE id=? AND source=? AND
            (ref=? OR EXISTS (SELECT 1 FROM segment_cut_refs WHERE root=records.id AND clip=?))""",
            arrayOf(recordId, Sources.AUDIO, audioSourceRef(clipId), clipId)).use { row ->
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

    /** The timeline cache can be restored before the next successful sync. */
    @Synchronized internal fun withdrawnTimelineIds(ids: Set<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        val deleted = deletedRecordIds(ids)
        val pending = pendingAudioWithdrawals()
        return if (pending.isEmpty()) deleted else deleted + pending.intersect(ids)
    }

    @Synchronized internal fun deletedRecordIds(ids: Set<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        val digest = MessageDigest.getInstance("SHA-256")
        val idByHash = ids.associateBy { hash("id:$it", digest) }
        // Bind a single parameter even when there are more IDs than SQLite allows in a placeholder list.
        return db.rawQuery(
            "SELECT hash FROM tombstones WHERE hash IN (SELECT value FROM json_each(?))",
            arrayOf(JSONArray(idByHash.keys).toString()),
        ).use { c -> buildSet { while (c.moveToNext()) add(idByHash.getValue(c.getString(0))) } }
    }

    private fun tombstone(key: String) {
        db.execSQL("INSERT OR IGNORE INTO tombstones(hash) VALUES(?)", arrayOf(hash(key)))
        if (archiveConfigured && lastStatementChanged()) withdrawArchive()
        if (backupConfigured) onBackupDeletion()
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
        storage.rawQuery("SELECT data FROM sync_connection WHERE slot=1", emptyArray<String>()).use {
            if (it.moveToFirst()) JSONObject(it.getString(0)) else null
        }

    /** Removes that cache after the upgrade saved the phone's own values, also from a removed connection. */
    @Synchronized internal fun retireLegacyAudioPolicy() {
        val data = syncConnection() ?: return
        if (data.remove("audio") == null) return
        writeSyncConnection(data)
        syncChanges.value++
    }

    @Synchronized internal fun retirePendingAudioSeed(connection: JSONObject) {
        val pairing = connection.pairedDestination() ?: return
        val current = syncConnection()?.takeIf { it.pairedDestination() == pairing } ?: return
        if (current.remove(PENDING_AUDIO_SEED) == null) return
        writeSyncConnection(current)
        syncChanges.value++
    }

    @Synchronized internal fun pairingKey(hub: String): Pair<String, String>? =
        storage.rawQuery("SELECT public,wrapped FROM sync_pairing_keys WHERE hub=?", arrayOf(hub)).use {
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
        // A sync round may have read its copy before offline audio initialization retired these fields.
        // Only pairing and the audio initialization paths own their lifetime.
        if (data != null && before != null) {
            if (!before.has("audio")) data.remove("audio")
            if (!before.has(PENDING_AUDIO_SEED)) data.remove(PENDING_AUDIO_SEED)
            ComputerBackup.retainWithdrawal(before, data)
        }
        storeSyncConnection(before, data)
    }

    private fun storeSyncConnection(before: JSONObject?, data: JSONObject?, replaceContinuityKey: Boolean = false) {
        val changedDestination = data.resetSummaryPointLimitWhenPairingChanges(before)
        val revokeDrive = before.driveTarget()?.let { it != data.driveTarget() } == true
        // A computer can stop and restart while the phone is offline. The
        // enrollment slot survives, but consent for the prior archive does not.
        val offerChanged = ComputerBackup.read(before)?.join?.archiveSession != ComputerBackup.read(data)?.join?.archiveSession
        val oldRelay = before.textSyncBinding()
        val nextRelay = data.textSyncBinding()
        val changedTextRelay = changedDestination || oldRelay != nextRelay
        transaction {
            if (changedTextRelay) {
                clearTextSync()
                data?.remove("textSyncGrant")
                data?.remove("textSyncRetryAt")
                data?.remove("textSyncSince")
                val oldSpace = before?.optionalString("textSyncSpace")
                if (changedDestination || (nextRelay != null && oldSpace != nextRelay.space)) {
                    data?.remove("textSyncEpoch")
                    data?.remove("textSyncGeneration")
                    data?.remove("textSyncSpace")
                }
                if (nextRelay != null && data.liveDestination() != null) data?.put("textSyncSince", System.currentTimeMillis())
            }
            val destination = data.liveDestination()
            if (changedDestination || before.sharedGrant() != data.sharedGrant()) db.delete("shared_writes", null, null)
            if (changedDestination) {
                // Preserve the proof even when upgrading with an older, still-paired connection.
                rememberPairingKey(before)
                if (replaceContinuityKey && destination != null) db.delete("sync_pairing_keys", "hub=?", arrayOf(destination.hub))
                rememberPairingKey(data)
                db.delete("sync_deletes", null, null)
                db.delete("mac_summaries", null, null)
                summaryTerms.clear()
                destination?.let {
                    // A hub can resend an already acknowledged purge to a new device ID.
                    // An empty poll for the old device cannot establish its first receipt.
                    db.execSQL("UPDATE legacy_audio_hubs SET checked=0 WHERE hub=?", arrayOf(it.hub))
                    bindUnassignedRecords(it.hub)
                }
            }
            // Losing the offer must survive a restart, even if a later sync
            // shows the same slot again. Preserve the old key for recovery.
            if (revokeDrive) {
                db.execSQL("UPDATE phone_drive_backup SET data=json_set(data,'$.state',?)",
                    arrayOf(DriveState.RECONFIRM.name))
            }
            if (revokeDrive || offerChanged) archives.revoke(forget = false)
            writeSyncConnection(data)
        }
        if (revokeDrive || offerChanged) archiveChanged(false)
        if (revokeDrive) driveChanges.value++
        if (changedDestination) {
            lineConflictHeads.clear()
            operationDestination = data.liveDestination()
            withOperationJournal { }
            clearPreviousRecentDeliveries()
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
            ) UPDATE main.records SET sync_hub=a.hub FROM assigned a WHERE records.id=a.id""", arrayOf(hub))
    }

    @Synchronized internal fun isActive(destination: SyncDestination): Boolean = syncConnection().liveDestination() == destination

    // Capture observations snapshot this without opening the database or waiting on the Vault lock.
    internal fun operationDestination(): SyncDestination? = operationDestination

    private fun clearPreviousRecentDeliveries() {
        runCatching {
            val store = recentOperations
            transaction { store.binding(operationDestination?.let(::operationScope)) }
        }
    }

    @Synchronized internal fun writeRecentOperation(event: RecentOperation, destination: SyncDestination?, gapAt: Long?) {
        val store = recentOperations
        transaction {
            val scope = destination?.takeIf { it == operationDestination }?.let(::operationScope)
            store.write(event, scope, System.currentTimeMillis(), gapAt)
        }
    }

    @Synchronized internal fun recentOperationSnapshot(now: Long, gapAt: Long?): RecentOperationsSnapshot {
        val store = recentOperations
        return transaction { store.snapshot(now, gapAt) }
    }

    @Synchronized internal fun pruneRecentOperations() {
        val store = recentOperations
        transaction { store.prune(System.currentTimeMillis()) }
    }

    @Synchronized internal fun <T> withRecentOperationDelivery(
        destination: SyncDestination, block: RecentOperationStore.(String) -> T,
    ): T? {
        if (destination != operationDestination) return null
        val store = recentOperations
        return transaction { store.block(operationScope(destination)) }
    }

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
                JSONArray(excluded + pendingAudioWithdrawals()).toString() + limit.toString()).toTypedArray(),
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

    @Synchronized internal fun registeredCuts(destination: SyncDestination) = storage.rawQuery(
        "SELECT root,manifest FROM segment_registered WHERE hub=? AND device=?", arrayOf(destination.hub, destination.device)
    ).use { cursor -> buildMap { while (cursor.moveToNext()) put(cursor.getString(0), cursor.getString(1)) } }

    @Synchronized internal fun registeredCutRoots(roots: Set<String>): Set<String> {
        val destination = syncConnection().liveDestination() ?: return emptySet()
        return storage.rawQuery(
            "SELECT root FROM segment_registered WHERE hub=? AND device=? AND root IN (SELECT value FROM json_each(?))",
            arrayOf(destination.hub, destination.device, JSONArray(roots).toString()),
        ).use { cursor -> buildSet { while (cursor.moveToNext()) add(cursor.getString(0)) } }
    }

    @Synchronized internal fun registeredCut(destination: SyncDestination, root: String, manifest: String) {
        if (!isActive(destination) || !confirmedCutRoot(destination, root)) return
        storage.execSQL("INSERT OR IGNORE INTO segment_registered VALUES(?,?,?,?)",
            arrayOf(destination.hub, destination.device, root, manifest))
        changes.value++
    }

    @Synchronized internal fun segmentCursors(hub: String): List<SegmentCursor> = storage.rawQuery(
        "SELECT device,role,seq,pending FROM segment_cursor WHERE hub=?", arrayOf(hub)
    ).use { cursor -> buildList {
        while (cursor.moveToNext()) add(SegmentCursor(cursor.getString(0), cursor.getString(1), cursor.getLong(2), cursor.getString(3)))
    } }

    @Synchronized internal fun saveSegmentCursor(hub: String, cursor: SegmentCursor) {
        storage.execSQL("INSERT OR REPLACE INTO segment_cursor VALUES(?,?,?,?,?)",
            arrayOf<Any?>(hub, cursor.device, cursor.role, cursor.seq, cursor.pending))
    }

    @Synchronized internal fun confirmedCutRoot(destination: SyncDestination, id: String) =
        deliveryState(destination, id) == "confirmed" && latestCorrection(id) == null && canCorrectConversationLine(id)

    private fun deliveryState(destination: SyncDestination, id: String): String? = db.rawQuery(
        "SELECT state FROM record_deliveries WHERE hub=? AND device=? AND id=?", arrayOf(destination.hub, destination.device, id),
    ).use { if (it.moveToFirst()) it.getString(0) else null }

    private fun hubDeliveryState(hub: String, id: String): String? = db.rawQuery(
        "SELECT state FROM record_deliveries WHERE hub=? AND id=?", arrayOf(hub, id),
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

    @Synchronized internal fun applyReceipt(
        destination: SyncDestination, ids: List<String>, rejected: Map<Int, String>,
        deferred: Set<String> = emptySet(), conflicts: Map<Int, TranscriptLineConflict> = emptyMap(),
    ) {
        if (!isActive(destination)) return
        val invalidated = mutableSetOf<String>()
        val receivedConflicts = mutableMapOf<String, TranscriptLineConflict>()
        transaction {
            ids.forEachIndexed { position, id ->
                if (id !in deferred && deliveryState(destination, id) == "sending") {
                    val reason = rejected[position]
                    val lineConflict = reason == LINE_CORRECTION_CONFLICT && lineCorrection(id) != null
                    val head = conflicts[position]?.takeIf { lineConflict }
                    val savedReason = if (head == null) reason else "$LINE_CORRECTION_CONFLICT|${head.revisionId.orEmpty()}"
                    setDeliveryState(destination, id, if (reason == null) "confirmed" else "rejected", savedReason)
                    if (reason != null && !lineConflict) dirtyTextSync(rootOf(id))
                    if (reason == null) db.execSQL("UPDATE main.records SET sync_hub=? WHERE id=? AND sync_hub IS NULL",
                        arrayOf(destination.hub, id))
                    if (lineConflict) {
                        exportRevision++
                        if (head != null) receivedConflicts[id] = head
                        rootOf(id).let { root ->
                            dirtyTextSync(root)
                            deleteSummariesForRecord(root)
                            invalidated += root
                        }
                    }
                }
            }
        }
        lineConflictHeads.putAll(receivedConflicts)
        invalidated.forEach(onTranscriptInvalidated)
        changes.value++
    }

    @Synchronized internal fun pendingDeletes(destination: SyncDestination, excluded: Set<String> = emptySet()): List<String> =
        if (!isActive(destination)) emptyList() else db.rawQuery("SELECT id FROM sync_deletes WHERE id NOT IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 100",
            arrayOf(JSONArray(excluded).toString())).use { c ->
            buildList { while (c.moveToNext()) add(c.getString(0)) }
        }

    /** Corrections at any depth of these records, including sentence edits that name one as their base revision. */
    @Synchronized internal fun correctionsOf(ids: Set<String>): Set<String> =
        if (ids.isEmpty()) emptySet() else db.rawQuery(RECORD_DELETION_TARGETS, arrayOf(JSONArray(ids.toList()).toString())).use { c ->
            buildSet { while (c.moveToNext()) c.getString(1).takeIf { it !in ids }?.let(::add) }
        }

    /** A cached item can cite the corrected root or one of the revisions that will disappear. */
    @Synchronized internal fun timelineIdsForDeletion(ids: Set<String>): Set<String> =
        ids + ids.map(::rootOf) + correctionsOf(ids)

    @Synchronized internal fun confirmDeletes(destination: SyncDestination, ids: List<String>) {
        if (!isActive(destination)) return
        transaction { ids.forEach { db.delete("sync_deletes", "id=?", arrayOf(it)) } }
    }

    // Payloads are opaque. Storage only needs the grant and affected roots to enforce withdrawals.
    @Synchronized internal fun pendingEdits(blocked: Boolean, limit: Int): List<String> =
        db.rawQuery("SELECT data FROM shared_writes WHERE blocked=? ORDER BY rowid LIMIT ?",
            arrayOf(if (blocked) "1" else "0", limit.toString())).use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
        }

    @Synchronized internal fun queueEdit(
        grant: SharedGrant, id: String, roots: Set<String>, payload: String, replaces: String?,
    ): Boolean {
        if (syncConnection().sharedGrant() != grant || deletedRecordIds(roots).isNotEmpty()) return false
        transaction {
            // Only the user's second confirmation can replace a conflicting operation.
            if (replaces != null) check(db.delete("shared_writes", "id=? AND blocked=1", arrayOf(replaces)) == 1)
            db.execSQL("INSERT INTO shared_writes VALUES(?,?,?,0)", arrayOf(id, JSONArray(roots).toString(), payload))
        }
        syncChanges.value++
        return true
    }

    @Synchronized internal fun withdrawSharedWrites(grant: SharedGrant, gone: Set<String>): Boolean {
        if (gone.isEmpty() || syncConnection().sharedGrant() != grant) return false
        return removeSharedWrites(gone)
    }

    private fun removeSharedWrites(gone: Set<String>): Boolean {
        val removed = db.delete("shared_writes", """
            EXISTS (SELECT 1 FROM json_each(shared_writes.roots) AS member
                WHERE member.value IN (SELECT value FROM json_each(?)))
        """.trimIndent(), arrayOf(JSONArray(gone).toString()))
        if (removed > 0) syncChanges.value++
        return removed > 0
    }

    @Synchronized internal fun finishEdit(grant: SharedGrant, id: String, blocked: Boolean) {
        if (syncConnection().sharedGrant() != grant) return
        if (blocked) db.execSQL("UPDATE shared_writes SET blocked=1 WHERE id=?", arrayOf(id))
        else db.delete("shared_writes", "id=?", arrayOf(id))
        syncChanges.value++
    }

    @Synchronized internal fun pendingCount(): Int {
        val connection = syncConnection() ?: return 0
        val destination = connection.liveDestination() ?: return 0
        val replayLegacy = connection.optBoolean("replayLegacy")
        val shared = db.rawQuery("SELECT count(*) FROM shared_writes WHERE blocked=0", emptyArray<String>()).use {
            it.moveToFirst(); it.getInt(0)
        }
        return shared + pendingIds(destination, replayLegacy, -1).count { uploadableWire(it, destination, replayLegacy) != null }
    }

    internal fun textSyncOutbox(destination: SyncDestination): TextSyncOutbox = object : TextSyncOutbox {
        override fun entries(all: Boolean) = textSyncEntries(all)
        override fun record(entry: TextSyncEntry) = textSyncRecord(destination, entry)
        override fun prepare(entry: TextSyncEntry, next: TextSyncState, expected: TextSyncRecord?) =
            prepareTextSync(destination, entry, next, expected)
        override fun finish(entry: TextSyncEntry, next: TextSyncState, expected: TextSyncRecord?) =
            finishTextSync(destination, entry, next, expected)
        override fun remove(root: String) = removeTextSync(root)
        override fun withdraw(root: String) = withdrawTextSync(root)
        override fun clear(attemptedOnly: Boolean) = clearTextSync(attemptedOnly)
    }

    @Synchronized private fun textSyncEntries(all: Boolean): List<TextSyncEntry> =
        db.rawQuery("SELECT root,slot,state,withdraw FROM text_sync WHERE dirty=1 OR ?='1' ORDER BY withdraw DESC,rowid",
            arrayOf(if (all) "1" else "0"))
            .use { rows -> buildList {
                while (rows.moveToNext()) add(TextSyncEntry(rows.getString(0), rows.getString(1),
                    rows.getString(2)?.let { TextSyncState.read(JSONObject(it)) }, rows.getInt(3) != 0))
            } }

    @Synchronized private fun textSyncRecord(destination: SyncDestination, entry: TextSyncEntry): TextSyncRecord? {
        if (!isActive(destination) || entry.root in fencedRecords ||
            db.rawQuery("SELECT withdraw FROM text_sync WHERE root=?", arrayOf(entry.root)).use {
                !it.moveToFirst() || it.getInt(0) != 0
            }) return null
        val root = get(entry.root) ?: return null
        val connection = syncConnection() ?: return null
        val replayLegacy = connection.optBoolean("replayLegacy")
        val initial = entry.state == null
        val hubState = hubDeliveryState(destination.hub, root.id)
        if (root.source != Sources.AUDIO || hubState == "rejected" || privateVersionHubs(root.id).isNotEmpty() ||
            (initial && (syncState(root.id) != null || hubState != null))) return null
        val rootWire = uploadableWire(root.id, destination, replayLegacy) ?: return null
        val current = latestCorrection(root.id) ?: root
        if (uploadableWire(current.id, destination, replayLegacy) == null) return null
        val wire = JSONObject(rootWire)
        val text = JSONObject().put("id", root.id).put("version_id", current.id).put("device", destination.device)
            .put("source", Sources.AUDIO).put("kind", "event").put("sensitivity", "normal")
            .put("title", current.title).put("body", current.body).put("t_start", wire.getString("t_start"))
            .put("t_end", wire.optionalString("t_end"))
        val record = JSONObject(rootWire).put("device", destination.device)
        if (carriesSummaryExclusion(root.id)) record.put("distill_excluded", true)
        return TextSyncRecord(text, record)
    }

    /** Persist the immutable wire before its first possible network side effect. */
    @Synchronized private fun prepareTextSync(
        destination: SyncDestination, entry: TextSyncEntry, next: TextSyncState, expected: TextSyncRecord?,
    ): Boolean {
        if (expected != null && !matchesTextSync(destination, entry, expected)) return false
        if (!isActive(destination) || !db.rawQuery("SELECT 1 FROM text_sync WHERE root=? AND slot=?",
                arrayOf(entry.root, entry.slot)).use { it.moveToFirst() }) return false
        transaction {
            if (next.rev == 1L) trackRecordAttempt(destination, entry.root)
            saveTextSync(entry.root, next)
        }
        return true
    }

    @Synchronized private fun finishTextSync(
        destination: SyncDestination, entry: TextSyncEntry, state: TextSyncState, expected: TextSyncRecord?,
    ): Boolean {
        val stable = expected != null && matchesTextSync(destination, entry.copy(state = state), expected)
        db.execSQL("UPDATE text_sync SET state=?,dirty=? WHERE root=?",
            arrayOf<Any>(state.json().toString(), if (stable) 0 else 1, entry.root))
        return stable
    }

    private fun matchesTextSync(destination: SyncDestination, entry: TextSyncEntry, expected: TextSyncRecord): Boolean {
        val current = textSyncRecord(destination, entry) ?: return false
        return current.text.toString() == expected.text.toString() && current.up.toString() == expected.up.toString()
    }

    private fun saveTextSync(root: String, state: TextSyncState) {
        db.execSQL("UPDATE text_sync SET state=? WHERE root=?", arrayOf(state.json().toString(), root))
    }

    @Synchronized private fun removeTextSync(root: String) { db.delete("text_sync", "root=?", arrayOf(root)) }

    @Synchronized private fun clearTextSync(attemptedOnly: Boolean = false) {
        db.delete("text_sync", if (attemptedOnly) "state IS NOT NULL" else null, null)
    }

    @Synchronized private fun withdrawTextSync(root: String) = markTextWithdrawal(root)

    private fun dirtyTextSync(root: String) {
        db.execSQL("UPDATE text_sync SET dirty=1 WHERE root=?", arrayOf(root))
    }

    private fun markTextWithdrawal(root: String) {
        // Erase the retry ciphertext immediately; only its slot and last attempted revision are needed to withdraw.
        db.execSQL("UPDATE text_sync SET withdraw=1,dirty=1,state=json_remove(state,'$.packet') WHERE root=?", arrayOf(root))
    }

    @Synchronized internal fun canRetryUpload(destination: SyncDestination, id: String): Boolean {
        val connection = syncConnection() ?: return false
        return connection.liveDestination() == destination && deliveryState(destination, id) == "sending" &&
            uploadableWire(id, destination, connection.optBoolean("replayLegacy")) != null
    }

    @Synchronized internal fun rejectedReasons(includeReasons: Boolean): Map<String, Int> {
        val hub = syncConnection().liveDestination()?.hub ?: return emptyMap()
        // A sentence edit that lost to a newer version is offered again on its conversation page, not reported here.
        val pending = "FROM record_deliveries WHERE hub=? AND state='rejected' AND coalesce(reason,'') NOT LIKE ?"
        return db.rawQuery(
            if (includeReasons) "SELECT reason,count(*) $pending GROUP BY reason ORDER BY count(*) DESC"
            else "SELECT '',count(*) $pending",
            arrayOf(hub, "$LINE_CORRECTION_CONFLICT%"),
        ).use { c -> buildMap { while (c.moveToNext()) if (c.getInt(1) > 0) put(c.getString(0), c.getInt(1)) } }
    }

    @Synchronized internal fun applyChanges(destination: SyncDestination, page: List<RecordChange>) {
        if (!isActive(destination)) return
        transaction {
            for (change in page) when (change) {
                is RecordChange.Delete -> {
                    check(!awaitingAudioCut(destination, change)) { "Audio replacement pending" }
                    if (change.source != null && change.ref != null) tombstone(change.source + ":" + change.ref)
                    deleteTree(change.id, null)
                }
                is RecordChange.Correction -> insertRemoteCorrection(destination, change.record)
                is RecordChange.ParticipantName -> receiveParticipantAlias(destination, change.change)
                is RecordChange.SummaryExclusion -> {
                    if (!hasTombstone("id:${change.id}")) {
                        // Other hubs already holding this recording still need to learn about a new exclusion.
                        db.execSQL("""UPDATE record_deliveries SET state='sending' WHERE id=? AND hub<>? AND state='confirmed'
                            AND NOT EXISTS (SELECT 1 FROM summary_exclusions e WHERE e.id=record_deliveries.id)""",
                            arrayOf(change.id, destination.hub))
                        db.execSQL("INSERT OR IGNORE INTO summary_exclusions VALUES(?)", arrayOf(change.id))
                        if (archiveConfigured && lastStatementChanged()) withdrawArchive()
                        exportRevision++
                        dirtyTextSync(change.id)
                        deleteSummariesForRecord(change.id)
                    }
                }
            }
        }
        lineConflictHeads.entries.removeAll { it.value.revisionId?.let { id -> get(id) != null } == true }
        if (page.isNotEmpty()) changes.value++
    }

    private fun insertRemoteCorrection(destination: SyncDestination, record: JSONObject) {
        val id = record.getString("id")
        val parent = record.getString("corrects")
        if (wire(id) != null || hasTombstone("id:" + id) || hasTombstone("id:" + parent)) return
        check(record.getString("source") == Sources.CORRECTION)
        val extra = record.optJSONObject("context")?.optJSONObject("extra")
        val expected = (extra?.optJSONObject(LINE_CORRECTION_KEY) ?: extra?.optJSONObject(SPEAKER_CORRECTION_KEY))
            ?.optionalString("expected_revision_id")
        if (expected != null && hasTombstone("id:" + expected)) {
            deleteTree(id, null)
            return
        }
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
        db.insertOrThrow("main.records", null, values)
        exportRevision++
        onTranscriptInvalidated(parent)
        setSyncState(id, "remote")
        val root = rootOf(parent)
        dirtyTextSync(root)
        deleteSummariesForRecord(root)
        if (record.getString("sensitivity") == "private") {
            withdrawArchive()
            localActivities.removeFor(root)
            markTextWithdrawal(root)
        }
    }

    @Synchronized fun close() { storage.close() }
    private companion object {
        const val CHAT_AND_MICROPHONE_SCOPE = 1
        const val RECORD_VERSIONS = """WITH RECURSIVE tree(id) AS (
            SELECT id FROM records WHERE id=?
            UNION SELECT r.id FROM records r JOIN tree t ON r.corrects=t.id
        )"""
        /**
         * CROSS JOIN keeps the given IDs as the outer loop. With a plain JOIN SQLite walks every recording by source
         * and parses its wire JSON, once per call; the conversation page calls this per record (2026-12-14: ~9 s).
         */
        const val LOCAL_ACTIVITY_RECORDS = """SELECT r.id,r.ref FROM json_each(?) members CROSS JOIN records r ON r.id=members.value
               WHERE r.source=? AND r.corrects IS NULL AND json_extract(r.wire,'$.device')=?
                 AND json_extract(r.wire,'$.capture.method')='asr'
                 AND NOT EXISTS (SELECT 1 FROM sync_records s WHERE s.id=r.id AND s.state='remote')"""
    }

    private fun hash(text: String, digest: MessageDigest = MessageDigest.getInstance("SHA-256")) =
        buildString(64) {
            for (byte in digest.digest(text.toByteArray())) {
                append(Character.forDigit((byte.toInt() ushr 4) and 0xf, 16))
                append(Character.forDigit(byte.toInt() and 0xf, 16))
            }
        }
}

/** Record mutations stored together as one incoming page. */
internal sealed interface RecordChange {
    data class Delete(val id: String, val source: String?, val ref: String?) : RecordChange
    data class Correction(val record: JSONObject) : RecordChange
    data class SummaryExclusion(val id: String) : RecordChange
    data class ParticipantName(val change: AliasChange) : RecordChange
}

internal const val RECORD_TOO_LARGE = "record_too_large"

internal data class WeChatImportCounts(val saved: Int, val skipped: Int, val previouslySaved: Int)

/** Delivery history belongs to the hub. Only its currently paired device may send or apply replies. */
internal data class ExplicitAudioHold(val before: Long?, val refs: Set<String>)
internal data class DeletionImpact(val corrections: Set<String>, val computer: SyncDestination?)
internal data class ReviewedRecordDeletion(val id: String, val source: String, val impact: DeletionImpact)

/** secure_delete already erased the rows. The durable queue survives a failed wake-up, and
 * a failed compaction only delays reclaiming free pages. Neither undoes a committed deletion. */
internal fun publishDeletion(
    changes: MutableStateFlow<Long>, notifySync: (() -> Unit)?, withdraw: () -> Unit = {}, compact: () -> Unit = {},
) {
    changes.value++
    runCatching(withdraw)
    if (notifySync != null) runCatching(notifySync)
    runCatching(compact)
}

internal data class SyncDestination(val hub: String, val device: String)

internal data class SharedGrant(val destination: SyncDestination, val revision: Long)

internal fun JSONObject?.sharedGrant(): SharedGrant? {
    val destination = this.liveDestination() ?: return null
    if (this == null || optionalString("role") != "view") return null
    val revision = when (val value = opt("shared_revision")) {
        is Long -> value
        is Int -> value.toLong()
        else -> return null
    }
    return SharedGrant(destination, revision).takeIf { revision > 0 }
}

internal fun JSONObject?.liveDestination(): SyncDestination? {
    if (this == null || optBoolean("removed")) return null
    return pairedDestination()
}

private fun JSONObject.pairedDestination(): SyncDestination? {
    return SyncDestination(optionalString("hub") ?: return null, optionalString("device") ?: return null)
}

private const val SUMMARY_MAX_POINTS_FIELD = "summary_max_points"

/** A missing capability means 500 per scene, even when a previously paired hub accepted more. */
internal class SummaryRecordLimits(reply: JSONObject? = null) {
    private val announced = when (val value = reply?.opt("summary_max_records")) {
        is Int, is Long -> (value as Number).toLong().takeIf { it > 0 }?.coerceAtMost(25_000)?.toInt()
        else -> null
    }
    val perScene = announced ?: 500
    val legacy = announced == null

    fun batch(
        candidates: List<Pair<ConversationSummary, Map<String, String>>>,
        include: (ConversationSummary) -> Boolean = { true },
        ready: (ConversationSummary, Map<String, String>) -> Boolean,
    ): List<ConversationSummary> = buildList {
        var remaining = announced ?: 25_000
        for ((summary, current) in candidates) {
            val count = summary.recordIds.size
            if (count > perScene || count > remaining || !ready(summary, current) || !include(summary)) continue
            add(summary)
            remaining -= count
            if (size == 50 || remaining == 0) break
        }
    }
}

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

/**
 * A conversation summary of this phone's records, written by the phone itself. [recordRevisions] maps every root to
 * the text version it was written from; null only for summaries saved before versions were kept.
 */
internal data class ConversationSummary(val id: String, val recordIds: List<String>, val start: Long, val end: Long,
    val title: String, val summary: String, val points: List<String>, val pointSources: List<List<ConversationPointSource>>? = null,
    val recordRevisions: Map<String, String>? = null, val nameSpellings: List<NameSpelling> = emptyList(),
    val aliasRevisions: Map<String, List<String>> = emptyMap()) {
    fun uploadJson(pointLimit: Int = points.size): JSONObject = JSONObject().put("id", id).put("record_ids", JSONArray(recordIds))
        .put("title", title).put("summary", summary).put("points", JSONArray(points.take(pointLimit))).apply {
            pointSources?.let { put("point_sources", it.take(pointLimit).toSourceJson()) }
            recordRevisions?.let { put("record_revisions", JSONObject(it)) }
            if (nameSpellings.isNotEmpty()) put("name_spellings", nameSpellings.toSpellingJson())
            if (aliasRevisions.isNotEmpty()) put("participant_alias_revisions", aliasVersionJson(aliasRevisions))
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

private fun aliasVersionJson(versions: Map<String, List<String>>) =
    JSONObject().apply { versions.forEach { (root, revisions) -> put(root, JSONArray(revisions)) } }

/**
 * Whether a saved summary still matches its recordings. With versions they must equal the current ones; an older
 * summary without versions only stays while no root has been edited.
 */
internal fun ownSummaryCurrent(saved: Map<String, String>?, current: Map<String, String>): Boolean =
    if (saved == null) current.all { (root, revision) -> root == revision } else saved == current

/**
 * Whether a destination can check a summary: it confirmed every root and holds each edit the summary used, either
 * because it confirmed the edit or because the edit came from that destination.
 */
internal fun summaryDeliverable(
    revisions: Map<String, String>, confirmed: (String) -> Boolean, fromTarget: (String) -> Boolean,
): Boolean = revisions.all { (root, revision) ->
    confirmed(root) && (revision == root || confirmed(revision) || fromTarget(revision))
}

private fun decodeRecordRevisions(json: JSONObject): Map<String, String>? = buildMap {
    for (key in json.keys()) put(key, json.opt(key) as? String ?: return null)
}

private fun List<List<ConversationPointSource>>.toSourceJson() = JSONArray(map { point ->
    JSONArray(point.map { source -> JSONObject().put("record_id", source.recordId)
        .put("revision_id", source.revisionId).put("line_index", source.lineIndex) })
})

internal fun decodeConversationSummary(json: JSONObject): ConversationSummary {
    val ids = json.getJSONArray("record_ids")
    val points = json.getJSONArray("points")
    return ConversationSummary(json.getString("id"), List(ids.length(), ids::getString),
        json.getLong("start_ms"), json.getLong("end_ms"), json.getString("title"), json.getString("summary"),
        List(points.length(), points::getString), decodePointSources(json.optJSONArray("point_sources"), points.length()),
        nameSpellings = decodeNameSpellings(json.optJSONArray("name_spellings")))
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
        before?.optBoolean("removed") != after?.optBoolean("removed")

/** The cross join lets recursion probe the materialized revision keys after parsing each edit once. */
internal const val RECORD_DELETION_TARGETS = """WITH RECURSIVE
    revisions(expected,id) AS MATERIALIZED (
        SELECT coalesce(json_extract(wire,'$.context.extra.$LINE_CORRECTION_KEY.expected_revision_id'),
            json_extract(wire,'$.context.extra.$SPEAKER_CORRECTION_KEY.expected_revision_id')), id
        FROM records WHERE source='manual.correction'
    ),
    targets(root,id) AS (
        SELECT value,value FROM json_each(?)
        UNION SELECT t.root,r.id FROM targets t JOIN records r ON r.corrects=t.id
        UNION SELECT t.root,r.id FROM targets t CROSS JOIN revisions r ON r.expected=t.id
    )
    SELECT root,id FROM targets"""

internal data class SegmentCursor(val device: String, val role: String, val seq: Long = 0, val pending: String? = null)
