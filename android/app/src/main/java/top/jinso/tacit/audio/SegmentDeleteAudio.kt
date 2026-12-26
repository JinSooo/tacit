package top.jinso.tacit.audio

import top.jinso.tacit.data.Vault
import java.io.File
import java.lang.ref.WeakReference

/** All audio stores in this process share the fence, including readers opened before preparation. */
internal class SegmentGate private constructor(dir: File) {
    @Volatile var unknown = File(dir, "segment-pending").exists() || File(dir, "segment-ready").exists()
    @Volatile var ids = emptySet<String>()
        private set
    @Volatile var epoch = 0L
        private set

    fun fence(next: Set<String>) {
        ids = next
        epoch++
        unknown = false
    }

    companion object {
        private val gates = mutableMapOf<File, WeakReference<SegmentGate>>()
        @Synchronized fun forDirectory(dir: File): SegmentGate {
            gates[dir]?.get()?.let { return it }
            gates.entries.removeAll { it.value.get() == null }
            return SegmentGate(dir).also { gates[dir] = WeakReference(it) }
        }
    }
}

/**
 * S must call recover before allowing work, and authenticate decisions outside the runtime lock.
 * A missing reply never means abort. Only one pending plan can own the shared index.
 *
 * With the index database, the metadata side of a cut is one manifest entry of kind "rows" ([SegmentIndexRows]):
 * PCM files are staged and moved as before, then the rows swap in one transaction. A cut prepared against the
 * legacy files (index.enc and <id>.meta.enc) finishes on those files; the index is not migrated while it is pending.
 */
internal class SegmentDeleteAudio(
    private val store: EncryptedAudioStore,
    private val vault: Vault,
    private val lock: Any,
    private val probe: (String) -> Unit = {},
) {
    private val files = store.segmentFiles(probe)
    private val journal = vault.segmentJournal
    private fun rows() = SegmentIndexRows(checkNotNull(store.indexDbOrNull()) { "录音索引不可用" })
    private fun List<SegmentFile>.rowsEntry() = singleOrNull { it.kind == "rows" }
    private fun <T> exclusive(action: () -> T) = synchronized(lock) {
        store.segmentExclusive { vault.segmentWrite(action) }
    }

    fun status(op: String): SegmentProgress? = synchronized(lock) { journal.status(op) }
    fun pendingPlan(op: String) = synchronized(lock) { journal.plan(op) }
    fun pending(): SegmentProgress? = synchronized(lock) { journal.status() }
    fun unacknowledged() = synchronized(lock) { journal.unacknowledged() }

    fun prepare(plan: SegmentDeletePlan): SegmentProgress = exclusive {
        val prior = journal.status(plan.opId)
        if (prior == null) {
            check(!files.stage.exists())
            // Registration survives packing, but the prepared plan binds the current ciphertext.
            // Reject an outdated snapshot before persisting STAGING or fencing any recording.
            verifySources(plan)
            journal.begin(plan)
            store.segmentFence(plan.blocks.map { it.id }, true)
            probe("staging")
        } else {
            check(journal.plan(plan.opId) == plan)
            check(prior.phase in setOf(SegmentPhase.STAGING, SegmentPhase.VERIFIED, SegmentPhase.PREPARED))
        }
        val ids = plan.blocks.map { it.id }
        if (prior != null) store.segmentFence(ids, true)
        if (!files.stage.exists()) check(files.stage.mkdir())
        files.sync(files.dir)
        if (prior?.phase != SegmentPhase.PREPARED) {
            val entries = stage(plan)
            journal.manifest(plan.opId, entries)
            advance(plan, SegmentPhase.VERIFIED)
        }
        refreshHead(plan)
        verifyPrepared(plan)
        advance(plan, SegmentPhase.PREPARED)
        checkNotNull(journal.status())
    }

    private fun stage(plan: SegmentDeletePlan): List<SegmentFile> {
        val database = store.indexDbOrNull() != null
        val old = if (database) rows().head(plan.roots.map { it.id }) else files.json(files.original("index.enc"))
        vault.validateSegment(plan, old)
        val entries = mutableListOf<SegmentFile>()
        for (block in plan.blocks) {
            if (block.ranges(listOf(plan.cut)).isEmpty()) continue
            val next = files.stagePcm(block, listOf(plan.cut))
            entries += SegmentFile(block.id, "pcm", block.ciphertext, next)
        }
        entries += if (database) listOf(rows().entry(plan)) else files.stageIndex(plan)
        return entries
    }

    // Ordinary capture may have appended unrelated transcripts since preparation.
    // Rebuild only while all original target metadata is intact, before publishing any file.
    private fun refreshHead(plan: SegmentDeletePlan) {
        val entries = journal.files(plan.opId)
        // Rows of other recordings are separate, so nothing unrelated can change the fenced rows' digest.
        entries.rowsEntry()?.let { check(rows().digest(plan) == it.old); return }
        val head = entries.single { it.kind == "head" }
        if (files.original(head.name).cutDigest() == head.old) return
        check(File(files.stage, head.name).matches(head.replacement))
        for (entry in entries.filter { it.kind == "meta" })
            check(files.original(entry.name).cutDigest() == entry.old)
        vault.validateSegment(plan, files.json(files.original(head.name)))
        journal.manifest(plan.opId, entries.filter { it.kind == "pcm" } + files.stageIndex(plan))
    }

    private fun verifySources(plan: SegmentDeletePlan) {
        for (block in plan.blocks) check(files.original(block.name).cutDigest() == block.ciphertext)
    }

    private fun verifyPrepared(plan: SegmentDeletePlan) {
        verifySources(plan)
        for (entry in journal.files(plan.opId)) {
            if (entry.kind == "rows") { rows().verifyPrepared(plan, entry); continue }
            check(files.original(entry.name).cutDigest() == entry.old)
            verify(File(files.stage, entry.name), entry)
        }
    }

    private fun verify(file: File, entry: SegmentFile) {
        check(file.cutDigest() == entry.replacement)
        files.read(file) { check(it.isNotEmpty()) }
    }

    private fun advance(plan: SegmentDeletePlan, phase: SegmentPhase, seq: Long? = null) {
        journal.advance(plan.opId, phase, seq)
        if (phase == SegmentPhase.ABORTED || phase == SegmentPhase.CLEANED) store.segmentFence(emptyList(), false)
        probe(phase.name.lowercase())
    }

    // H assigns public IDs only inside its commit. Rebind the retained LF groups, never
    // their content or intervals. All staged metadata can be recreated before publication.
    internal fun installReceipt(expected: SegmentProgress, seq: Long,
                                assigned: Map<String, List<Pair<String,String>>>): SegmentProgress = exclusive {
        check(expected.phase == SegmentPhase.PREPARED && journal.status(expected.opId) == expected)
        val plan = journal.plan(expected.opId)
        check(assigned.keys == plan.roots.map { it.id }.toSet())
        val final = plan.copy(roots = plan.roots.map { root ->
            val refs = assigned.getValue(root.id)
            check(refs.size == root.fragments.size)
            root.copy(fragments = root.fragments.mapIndexed { i, f ->
                f.copy(id = refs[i].first, ref = refs[i].second)
            })
        })
        val entries = journal.files(plan.opId)
        if (entries.rowsEntry() != null) {
            check(rows().digest(plan) == entries.rowsEntry()!!.old)
            vault.validateSegment(final, rows().head(final.roots.map { it.id }))
            journal.assign(final, entries.filter { it.kind == "pcm" } + rows().entry(final), seq)
        } else {
            for (entry in entries.filter { it.kind == "meta" })
                check(files.original(entry.name).cutDigest() == entry.old)
            vault.validateSegment(final, files.json(files.original("index.enc")))
            journal.assign(final, entries.filter { it.kind == "pcm" } + files.stageIndex(final), seq)
        }
        finish(final)
        checkNotNull(journal.status(plan.opId))
    }

    /** Supply only a decision bound to this exact progress identity, never a local expiry. */
    fun decide(expected: SegmentProgress, decision: SegmentDecision): SegmentProgress = exclusive {
        val current = checkNotNull(journal.status(expected.opId))
        check(current.copy(phase = expected.phase, seq = expected.seq) == expected)
        if (decision is SegmentDecision.Commit && current.seq != 0L) {
            check(current.seq == decision.seq)
            if (current.phase in setOf(SegmentPhase.ACKED, SegmentPhase.CLEANED)) return@exclusive current
        }
        if (current.phase == SegmentPhase.ABORTED && decision == SegmentDecision.Abort) return@exclusive current
        check(current.phase !in setOf(SegmentPhase.ABORTED, SegmentPhase.CLEANED, SegmentPhase.ACKED))
        val plan = journal.plan(current.opId)
        when (decision) {
            SegmentDecision.Abort -> {
                check(current.phase in setOf(SegmentPhase.STAGING, SegmentPhase.VERIFIED, SegmentPhase.PREPARED))
                discard()
                advance(plan, SegmentPhase.ABORTED)
            }
            is SegmentDecision.Commit -> {
                if (current.seq == 0L) {
                    check(current.phase == SegmentPhase.PREPARED && decision.seq > 0)
                    advance(plan, SegmentPhase.COMMITTED, decision.seq)
                }
                finish(plan)
            }
        }
        checkNotNull(journal.status(plan.opId))
    }

    fun recover(lookup: (SegmentProgress) -> SegmentDecision?): SegmentProgress? {
        val progress = pending() ?: return null
        val decision = if (progress.seq > 0) SegmentDecision.Commit(progress.seq) else lookup(progress)
        return if (decision == null) progress else decide(progress, decision)
    }

    fun acknowledge(cleaned: SegmentProgress) = exclusive {
        check(cleaned.phase == SegmentPhase.CLEANED)
        val saved = checkNotNull(journal.status(cleaned.opId))
        check(saved == cleaned || saved == cleaned.copy(phase = SegmentPhase.ACKED))
        journal.advance(cleaned.opId, SegmentPhase.ACKED)
    }

    private fun finish(plan: SegmentDeletePlan) {
        store.segmentFence(plan.blocks.map { it.id }, true)
        val op = plan.opId
        if (journal.status(op)?.phase == SegmentPhase.COMMITTED) {
            refreshHead(plan)
            advance(plan, SegmentPhase.BLOCKED)
        }
        if (journal.status(op)?.phase == SegmentPhase.BLOCKED) {
            publish(plan)
            probe("manifestSwapped")
            val database = journal.files(op).rowsEntry() != null
            vault.switchSegment(plan, if (database) rows().head(plan.roots.flatMap { r -> r.fragments.map { it.id } })
                else files.json(files.original("index.enc")))
            probe("textSwapped")
        }
        check(journal.status(op)?.phase in setOf(SegmentPhase.SWITCHED, SegmentPhase.PURGING))
        advance(plan, SegmentPhase.PURGING)
        for (entry in journal.files(op)) {
            if (entry.kind == "rows") check(rows().digest(plan) == entry.replacement)
            else verify(files.original(entry.name), entry)
        }
        vault.verifySegment(plan)
        discard()
        advance(plan, SegmentPhase.CLEANED)
    }

    private fun publish(plan: SegmentDeletePlan) {
        val op = plan.opId
        val rowsEntry = journal.files(op).rowsEntry()
        var entries = journal.files(op).filter { it.kind != "rows" }
        // The rows swap last, in one transaction: before it they hold the old digest, after it the new one.
        rowsEntry?.let { entry -> rows().digest(plan).let { check(it == entry.old || it == entry.replacement) } }
        // Validate the entire generation before moving even one block. After an interrupted publish
        // each file must be either the authenticated old version or the exact prepared ciphertext.
        val remaining = entries.filter { entry ->
            val hash = files.original(entry.name).cutDigest()
            check(hash == entry.old || hash == entry.replacement)
            hash == entry.old
        }
        val damaged = remaining.filterNot { File(files.stage, it.name).matches(it.replacement) }
        if (damaged.isNotEmpty()) {
            val repairs = mutableListOf<SegmentFile>()
            if (damaged.any { it.kind != "pcm" }) {
                check(remaining.containsAll(entries.filter { it.kind != "pcm" }))
                repairs += files.stageIndex(plan)
            }
            for (entry in damaged.filter { it.kind == "pcm" }) {
                val block = plan.blocks.single { it.id == entry.id }
                repairs += entry.copy(replacement = files.stagePcm(block, listOf(plan.cut)))
            }
            entries = entries.map { e -> repairs.singleOrNull { it.name == e.name } ?: e }
            journal.manifest(op, entries + listOfNotNull(rowsEntry))
        }
        for (entry in entries) {
            val target = files.original(entry.name)
            verify(if (target.matches(entry.replacement)) target else File(files.stage, entry.name), entry)
        }
        if (!files.ready.exists()) files.move(files.stage, files.ready)
        for ((i, entry) in entries.withIndex()) {
            val target = files.original(entry.name)
            val staged = File(files.stage, entry.name)
            if (target.cutDigest() != entry.replacement) {
                check(target.cutDigest() == entry.old)
                verify(staged, entry)
                files.move(staged, target)
            }
            verify(target, entry)
            if (i == 0) probe("firstFile")
        }
        files.sync(files.dir)
        rowsEntry?.let {
            rows().apply(plan, it)
            probe("rowsSwapped")
        }
    }

    private fun File.matches(digest: String) = isFile && cutDigest() == digest

    private fun discard() {
        if (files.stage.exists()) {
            for (file in checkNotNull(files.stage.listFiles())) check(file.isFile && file.delete())
            files.sync(files.stage)
            check(files.stage.delete())
        }
        files.sync(files.dir)
    }
}
