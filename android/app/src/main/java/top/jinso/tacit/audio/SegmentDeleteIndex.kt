package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.Base64

internal fun SegmentDeleteFiles.json(file: File) = read(file) { JSONObject(String(it, Charsets.UTF_8)) }

private fun SegmentDeleteFiles.stageJson(id: String, kind: String, value: JSONObject): SegmentFile {
    val entry = SegmentFile(id, kind, "", "")
    val staged = File(stage, entry.name)
    val bytes = value.toString().toByteArray()
    try {
        write(staged, bytes)
        read(staged) { check(it.contentEquals(bytes)) }
    } finally { bytes.fill(0) }
    return entry.copy(old = original(entry.name).cutDigest(), replacement = staged.cutDigest())
}

/** Require every selected utterance (including its continuation) to be wholly in or out. */
private fun SegmentDeletePlan.removed(block: SegmentDeleteBlock, row: JSONObject): Boolean {
    val start = row.getInt("start")
    val length = row.getInt("length")
    check(start in 0 until block.count && length in 1..block.count - start)
    val from = block.first + start
    val end = row.audioContinuation()?.let { tail ->
        val next = blocks.single { it.id == tail.clipId }
        check(start + length == block.count && next.first == block.end && tail.samples in 1..next.count)
        next.first + tail.samples
    } ?: (from + length)
    if (from > cut.last || end <= cut.first) return false
    check(from in cut && end - 1 in cut)
    return true
}

/** What a cut changes in the index: the cut blocks' clip metadata, and fragments that replace the root transcripts. */
internal class SegmentIndexChange(val clips: List<JSONObject>, val fragments: List<JSONObject>)

/**
 * The index change for [plan], from the committed root transcripts and block metadata. Checks that every selected
 * utterance is wholly in or out and that the plan's fragments are exactly the published lines that remain.
 */
internal fun segmentIndexChange(
    plan: SegmentDeletePlan, transcript: (String) -> JSONObject, clipOf: (SegmentDeleteBlock) -> JSONObject,
): SegmentIndexChange {
    val clips = mutableListOf<JSONObject>()
    val fragments = mutableListOf<JSONObject>()
    for (block in plan.blocks) {
        val clip = clipOf(block)
        check(clip.audioClipId() == block.id && clip.getInt("samples") == block.count &&
            clip.getBoolean("analyzed") && !clip.optBoolean("pendingImport"))
        val rows = clip.getJSONArray("utterances").objects()
        check(rows.all { it.optBoolean("done") && !it.has("text") })
        val retained = rows.toMutableList()
        val roots = plan.roots.filter { it.clip == block.id }
        val removed = rows.filter { plan.removed(block, it) }
        check(removed.all { row -> roots.any { it.id == row.optString("record") } })
        for (root in roots) {
            val text = transcript(root.id)
            check(text.getString("clipId") == block.id && text.getString("conversationId") == clip.getString("conversation"))
            val saved = text.getJSONArray("utterances").objects()
            val originalRows = rows.filter { it.optString("record") == root.id }
            check(saved.isNotEmpty() && saved.size == originalRows.size)
            saved.zip(originalRows).forEach { (s, row) ->
                check(row.getBoolean("done") && !row.has("text") &&
                    s.getInt("start") == row.getInt("start") && s.getInt("length") == row.getInt("length") &&
                    s.getString("speaker") == row.getString("speaker") && s.audioContinuation() == row.audioContinuation())
            }
            val published = saved.indices.filter { publishedUtteranceText(saved[it]) != null }
            val deleted = published.indices.filter { originalRows[published[it]] in removed }
            // A preceding utterance can end inside this block before its first LF line.
            check(deleted.isNotEmpty() || plan.cut.first < block.first && plan.cut.last >= block.first &&
                originalRows.all { block.first + it.getInt("start") > plan.cut.last })
            val expected = published.indices.filterNot { it in deleted }
            check(root.fragments.flatMap { it.lines } == expected)
            val groups = if (expected.isEmpty()) 0 else 1 + expected.zipWithNext().count { (a, b) -> b != a + 1 }
            check(root.fragments.size == groups)
            // An unpublished row has no LF position to carry over to a fragment.
            check(originalRows.indices.all { it in published || originalRows[it] in removed })
            for (part in root.fragments) {
                val selected = part.lines.map { published[it] }
                val retainedText = selected.map { index ->
                    originalRows[index].put("record", part.id)
                    JSONObject(saved[index], arrayOf("start", "length", "speaker", "label", "text", "nextAudio"))
                }
                val start = clip.getLong("start")
                val first = retainedText.minOf { it.getInt("start") }
                val end = retainedText.maxOf { it.getLong("start") + it.spokenSamples() }
                fragments += JSONObject().put("recordId", part.id).put("clipId", block.id)
                    .put("conversationId", text.getString("conversationId"))
                    .put("start", start + first * 1000L / SAMPLE_RATE).put("end", start + end * 1000L / SAMPLE_RATE)
                    .put("utterances", JSONArray(retainedText))
            }
        }
        if (roots.isNotEmpty()) {
            retained.removeAll(removed.toSet())
            clip.put("utterances", JSONArray(retained)).put("segmentSplit", true)
            if (retained.isEmpty() && !clip.has("previousAudio")) clip.keepOriginal(null)
            clips += clip
        }
    }
    return SegmentIndexChange(clips, fragments)
}

/** Legacy layout: stage the changed `<id>.meta.enc` files and a new `index.enc`. */
internal fun SegmentDeleteFiles.stageIndex(plan: SegmentDeletePlan): List<SegmentFile> {
    val head = json(original("index.enc"))
    check(!head.has("clips") && !head.has("speakers"))
    val transcripts = head.getJSONArray("transcripts").objects()
    val targets = plan.roots.associateBy { it.id }
    val change = segmentIndexChange(plan, { id -> transcripts.single { it.getString("recordId") == id } }) { block ->
        json(original(block.id + META))
    }
    val output = change.clips.map { stageJson(it.audioClipId(), "meta", it) }.toMutableList()
    val keep = transcripts.filterNot { it.getString("recordId") in targets } + change.fragments
    head.put("transcripts", JSONArray(keep))
    output += stageJson("", "head", head)
    return output
}

/**
 * Database layout: one manifest entry (kind "rows") stands for the blocks' clip rows and the transcripts of the
 * roots and fragments. Its digests cover the stored JSON of exactly those rows that exist, so "old" is the state
 * before the cut and "new" the state after; the swap itself is one transaction. Nothing is staged on disk: the
 * replacement is recomputed from the old rows, which the fence keeps unchanged, and must match its digest.
 */
internal class SegmentIndexRows(private val db: AudioIndexDb) {
    private fun ids(plan: SegmentDeletePlan) = plan.roots.map { it.id } + plan.roots.flatMap { r -> r.fragments.map { it.id } }

    /** The rows' transcripts in the shape the Vault checks against ({"transcripts": [...]}). */
    fun head(recordIds: Collection<String>): JSONObject =
        JSONObject().put("transcripts", JSONArray(db.transcripts(recordIds).values.map { JSONObject(it.json) }))

    fun clip(id: String): JSONObject = JSONObject(checkNotNull(db.clips(listOf(id))[id]).json)

    fun digest(plan: SegmentDeletePlan): String = digest(db.clips(plan.blocks.map { it.id }).values.map { it.id to it.json },
        db.transcripts(ids(plan)).values.map { it.recordId to it.json })

    private fun digest(clips: List<Pair<String, String>>, transcripts: List<Pair<String, String>>): String {
        val sha = MessageDigest.getInstance("SHA-256")
        for ((kind, rows) in listOf("clip" to clips, "transcript" to transcripts)) {
            for ((id, json) in rows.sortedBy { it.first }) sha.update("$kind:$id:$json\n".toByteArray(Charsets.UTF_8))
        }
        return Base64.getEncoder().encodeToString(sha.digest())
    }

    private class Replacement(val clips: List<ClipRow>, val fragments: List<TranscriptRow>, val digest: String)

    private fun replacement(plan: SegmentDeletePlan): Replacement {
        val clips = db.clips(plan.blocks.map { it.id })
        val roots = db.transcripts(plan.roots.map { it.id })
        val change = segmentIndexChange(plan, { JSONObject(checkNotNull(roots[it]).json) }) { block ->
            JSONObject(checkNotNull(clips[block.id]).json)
        }
        val changed = change.clips.map { ClipRow(it) }
        val fragments = change.fragments.map { TranscriptRow(it) }
        val after = clips.values.associate { it.id to it.json } + changed.associate { it.id to it.json }
        return Replacement(changed, fragments,
            digest(after.toList(), fragments.map { it.recordId to it.json }))
    }

    fun entry(plan: SegmentDeletePlan): SegmentFile = SegmentFile("", "rows", digest(plan), replacement(plan).digest)

    /** Checks a prepared entry still describes the committed rows and their replacement. */
    fun verifyPrepared(plan: SegmentDeletePlan, entry: SegmentFile) {
        check(digest(plan) == entry.old)
        check(replacement(plan).digest == entry.replacement)
    }

    /**
     * Swaps the rows in one transaction, then empties the write-ahead log so the removed text leaves the device;
     * the cut is not cleaned until both happened. A repeated call after the swap verifies it and checkpoints again.
     */
    fun apply(plan: SegmentDeletePlan, entry: SegmentFile) {
        val current = digest(plan)
        if (current == entry.replacement) {
            check(db.checkpoint()) { "录音索引日志未清空" }
            return
        }
        check(current == entry.old)
        val next = replacement(plan)
        check(next.digest == entry.replacement)
        db.write(AudioIndexChange().apply {
            next.clips.forEach(::clip)
            removedTranscripts += plan.roots.map { it.id }
            next.fragments.forEach(::transcript)
        })
        check(digest(plan) == entry.replacement)
        check(db.checkpoint()) { "录音索引日志未清空" }
    }
}
