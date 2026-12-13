package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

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

internal fun SegmentDeleteFiles.stageIndex(plan: SegmentDeletePlan): List<SegmentFile> {
    val head = json(original("index.enc"))
    check(!head.has("clips") && !head.has("speakers"))
    val transcripts = head.getJSONArray("transcripts").objects()
    val targets = plan.roots.associateBy { it.id }
    val keep = transcripts.filterNot { it.getString("recordId") in targets }.toMutableList()
    val output = mutableListOf<SegmentFile>()
    for (block in plan.blocks) {
        val clip = json(original(block.id + META))
        check(clip.audioClipId() == block.id && clip.getInt("samples") == block.count &&
            clip.getBoolean("analyzed") && !clip.optBoolean("pendingImport"))
        val rows = clip.getJSONArray("utterances").objects()
        check(rows.all { it.optBoolean("done") && !it.has("text") })
        val retained = rows.toMutableList()
        val roots = plan.roots.filter { it.clip == block.id }
        val removed = rows.filter { plan.removed(block, it) }
        check(removed.all { row -> roots.any { it.id == row.optString("record") } })
        for (root in roots) {
            val text = transcripts.single { it.getString("recordId") == root.id }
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
                keep += JSONObject().put("recordId", part.id).put("clipId", block.id)
                    .put("conversationId", text.getString("conversationId"))
                    .put("start", start + first * 1000L / SAMPLE_RATE).put("end", start + end * 1000L / SAMPLE_RATE)
                    .put("utterances", JSONArray(retainedText))
            }
        }
        if (roots.isNotEmpty()) {
            retained.removeAll(removed.toSet())
            clip.put("utterances", JSONArray(retained)).put("segmentSplit", true)
            output += stageJson(block.id, "meta", clip)
        }
    }
    head.put("transcripts", JSONArray(keep))
    output += stageJson("", "head", head)
    return output
}
