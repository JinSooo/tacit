package top.jinso.tacit.audio

import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.conversationSceneId

/** Stored inside the existing SQLCipher Vault. No secret key, text or file path is copied to this table. */
internal class SegmentDeleteJournal(private val db: SQLiteDatabase) {
    init {
        db.execSQL("CREATE TABLE IF NOT EXISTS segment_cut_refs(root TEXT PRIMARY KEY, clip TEXT NOT NULL)")
        db.execSQL("""CREATE TRIGGER IF NOT EXISTS remove_segment_cut_ref AFTER DELETE ON records
            BEGIN DELETE FROM segment_cut_refs WHERE root=OLD.id; END""")
        db.execSQL("""CREATE TABLE IF NOT EXISTS segment_cut_ops(
            op TEXT PRIMARY KEY, hub TEXT NOT NULL, origin TEXT NOT NULL, generation INTEGER NOT NULL,
            version TEXT NOT NULL, phase TEXT NOT NULL, seq INTEGER NOT NULL, plan TEXT, files TEXT)""")
    }

    fun status(op: String? = null): SegmentProgress? {
        val where = if (op == null) "plan IS NOT NULL" else "op=?"
        return db.rawQuery("SELECT hub,op,origin,generation,version,phase,seq FROM segment_cut_ops WHERE $where",
            listOfNotNull(op).toTypedArray()).use {
            if (!it.moveToFirst()) null else SegmentProgress(it.getString(0), it.getString(1), it.getString(2),
                it.getLong(3), it.getString(4), SegmentPhase.valueOf(it.getString(5)), it.getLong(6))
        }
    }

    // 0.32.0 discarded assignments after cleanup, but kept the authenticated operation.
    // A recording's UUID maps losslessly to origin. Never choose between competing receipts.
    fun soleCompletedHub(scene: String): String? {
        if (!conversationSceneId.matches(scene)) return null
        return db.rawQuery(
            """SELECT hub,phase,seq FROM segment_cut_ops
               WHERE origin=? AND phase<>'ABORTED' LIMIT 2""", arrayOf(segmentOrigin(scene))
        ).use { rows ->
            if (!rows.moveToFirst() || rows.getLong(2) <= 0 ||
                rows.getString(1) !in setOf("CLEANED", "ACKED")) return@use null
            val hub = rows.getString(0)
            if (rows.moveToNext()) null else hub
        }
    }

    fun begin(plan: SegmentDeletePlan) {
        check(status() == null)
        db.rawQuery("""SELECT max(generation) FROM segment_cut_ops WHERE hub=? AND origin=?
            AND phase IN ('CLEANED','ACKED')""", arrayOf(plan.hub, plan.origin)).use {
            check(it.moveToFirst() && (it.isNull(0) || it.getLong(0) == plan.oldGeneration))
        }
        db.execSQL("INSERT INTO segment_cut_ops VALUES(?,?,?,?,?,'STAGING',0,?,NULL)",
            arrayOf<Any>(plan.opId, plan.hub, plan.origin, plan.newGeneration, plan.manifestVersion, plan.encode()))
    }

    fun plan(op: String) = db.rawQuery("SELECT plan FROM segment_cut_ops WHERE op=?", arrayOf(op)).use {
        check(it.moveToFirst() && !it.isNull(0)) { "Operation already final" }
        SegmentDeletePlan.decode(it.getString(0))
    }

    /** Ordinary readers cannot see the fenced rows. Read only the clock of the registered anchor. */
    fun cleanupFence(plan: SegmentDeletePlan, wireRef: (String) -> String): SegmentCleanupFence {
        val anchor = plan.roots.first()
        val start = db.rawQuery("SELECT start FROM main.records WHERE id=?", arrayOf(anchor.id)).use {
            if (it.moveToFirst()) it.getLong(0) else null
        }
        return SegmentCleanupFence(plan, start, wireRef)
    }

    fun files(op: String) = db.rawQuery("SELECT files FROM segment_cut_ops WHERE op=?", arrayOf(op)).use {
        check(it.moveToFirst())
        JSONArray(it.getString(0)).objects().map { f ->
            SegmentFile(f.getString("id"), f.getString("kind"), f.getString("old"), f.getString("new"))
        }
    }

    fun manifest(op: String, files: List<SegmentFile>) {
        val json = JSONArray(files.map { JSONObject().put("id", it.id).put("kind", it.kind)
            .put("old", it.old).put("new", it.replacement) })
        db.execSQL("UPDATE segment_cut_ops SET files=? WHERE op=?", arrayOf(json.toString(), op))
    }

    fun assign(plan: SegmentDeletePlan, entries: List<SegmentFile>, seq: Long) {
        db.beginTransaction()
        try {
            check(status(plan.opId)?.phase == SegmentPhase.PREPARED && seq > 0)
            db.execSQL("UPDATE segment_cut_ops SET plan=? WHERE op=?", arrayOf(plan.encode(), plan.opId))
            manifest(plan.opId, entries)
            advance(plan.opId, SegmentPhase.COMMITTED, seq)
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    fun advance(op: String, phase: SegmentPhase, seq: Long? = null) {
        val discard = if (phase == SegmentPhase.CLEANED || phase == SegmentPhase.ABORTED) ",plan=NULL,files=NULL" else ""
        db.execSQL("UPDATE segment_cut_ops SET phase=?,seq=coalesce(?,seq)$discard WHERE op=?", arrayOf<Any?>(phase.name, seq, op))
    }

    fun unacknowledged(): List<SegmentProgress> =
        db.rawQuery("SELECT op FROM segment_cut_ops WHERE phase='CLEANED' ORDER BY seq", emptyArray<String>()).use {
            buildList { while (it.moveToNext()) add(checkNotNull(status(it.getString(0)))) }
        }
}

/** A preparation hides every block of a continuous run, including blocks with no published speech. */
internal class SegmentCleanupFence(plan: SegmentDeletePlan, anchorStart: Long?, wireRef: (String) -> String) {
    private val hub = plan.hub
    val recordIds: Set<String> = plan.roots.flatMapTo(mutableSetOf()) { root -> listOf(root.id) + root.fragments.map { it.id } }
    private val origin = plan.origin
    private val refs = plan.blocks.mapTo(mutableSetOf()) { wireRef(it.id) }
    private val samplesPerMs = SAMPLE_RATE / 1000
    private val start = anchorStart?.minus(plan.blocks.single { it.id == plan.roots.first().clip }.first / samplesPerMs)
    private val end = start?.plus((plan.blocks.maxOf { it.end } - 1) / samplesPerMs + 1)

    fun holds(ref: String): Boolean = ref in refs || ref == origin ||
        (conversationSceneId.matches(ref) && segmentOrigin(ref) == origin)

    // Until the receipt arrives the phone only has provisional IDs. A different, already installed
    // cut is safe to delete, even while this operation is waiting for its decision.
    fun defers(sender: String, id: String, ref: String?, known: (String, String) -> Boolean): Boolean =
        id in recordIds || ref != null && (holds(ref) || sender == hub && ref.startsWith("cut-") && !known(id, ref))

    // After a text swap the old anchor may be gone. Recovery must finish before a time-based purge.
    fun overlaps(from: Long, until: Long): Boolean = from < until &&
        (start == null || end == null || start < until && end > from)
}

internal data class SegmentFile(val id: String, val kind: String, val old: String, val replacement: String) {
    val name get() = when (kind) {
        "pcm" -> "$id.pcm.enc"
        "meta" -> id + META
        "head" -> "index.enc"
        "rows" -> AUDIO_INDEX_DB
        else -> error("Invalid audio manifest")
    }
}
