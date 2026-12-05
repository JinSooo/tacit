package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject

internal fun AudioErasureStore.eraseRecord(recordId: String, matchRef: (String) -> Boolean = { false }) {
    val text = transcripts().filter { it.getString("recordId") == recordId }
    val owners = text.mapTo(HashSet()) { it.getString("clipId") }
    clips().filter { clip ->
        matchRef(clip.audioClipId()) ||
            clip.getJSONArray("utterances").objects().any { it.optString("record") == recordId }
    }.mapTo(owners) { it.audioClipId() }
    eraseSpeech(owners, text, wholeOwner = { it in owners || matchRef(it) })
}

internal fun AudioErasureStore.eraseRemoteRecords(refs: Set<String>, wireRef: (String) -> String) {
    if (refs.isEmpty()) return
    fun matches(row: JSONObject, clipId: String, conversation: String) =
        row.optString(conversation) in refs || wireRef(clipId) in refs
    val text = transcripts().filter { matches(it, it.getString("clipId"), "conversationId") }
    val owners = text.mapTo(HashSet()) { it.getString("clipId") }
    clips().filter { matches(it, it.audioClipId(), "conversation") }.mapTo(owners) { it.audioClipId() }
    eraseSpeech(owners, text, wholeOwner = { it in owners || wireRef(it) in refs })
}

internal fun AudioErasureStore.erasePeriod(from: Long, until: Long) {
    fun touches(start: Long, end: Long) = start < until && end > from
    val owners = clips().filter { touches(it.getLong("start"), it.audioEnd()) }.mapTo(HashSet()) { it.audioClipId() }
    val text = transcripts().filter { touches(it.getLong("start"), it.getLong("end")) }
    val records = text.mapTo(HashSet()) { it.getString("recordId") }
    eraseSpeech(owners, text, wholeOwner = { it in owners }, rowsInPeriod = { clip, row ->
        row.optString("record") in records || row.audioContinuation() != null && clip.getLong("start").let { start ->
            val offset = row.getInt("start")
            touches(start + offset * 1000L / SAMPLE_RATE, start + (offset + row.spokenSamples()) * 1000L / SAMPLE_RATE)
        }
    }, removeEmptyConversations = true)
}

/**
 * Audio-only retention and space reclamation never enter here. Explicit deletion scrubs both PCM ranges,
 * before forgetting the transcript or the metadata needed to retry the operation.
 */
private fun AudioErasureStore.eraseSpeech(
    owners: Set<String>,
    text: List<JSONObject>,
    wholeOwner: (String) -> Boolean,
    rowsInPeriod: (JSONObject, JSONObject) -> Boolean = { _, _ -> false },
    removeEmptyConversations: Boolean = false,
) {
    val clips = clips()
    val drop = owners.toMutableSet()
    val trim = clips.filter { it.audioClipId() !in drop }.mapNotNull { clip ->
        val rows = clip.getJSONArray("utterances").objects().filter { rowsInPeriod(clip, it) }
        if (rows.isEmpty()) null else clip to rows.toSet()
    }
    val tails = buildMap {
        for ((clip, rows) in trim) for (row in rows) {
            row.audioContinuation()?.let { put(it.clipId, AudioContinuation(clip.audioClipId(), it.samples)) }
        }
        // A transcript can survive its PCM. Its tail may still be retained after its owner expired.
        for (transcript in text) for (row in transcript.getJSONArray("utterances").objects()) {
            row.audioContinuation()?.let { put(it.clipId, AudioContinuation(transcript.getString("clipId"), it.samples)) }
        }
    }
    for (clip in clips) {
        val id = clip.audioClipId()
        if (id in drop) continue
        val prefix = clip.audioContinuation("previousAudio") ?: continue
        if (prefix != tails[id] && !wholeOwner(prefix.clipId)) continue
        require(prefix.samples in 1..clip.getInt("samples"))
        val noRows = clip.getJSONArray("utterances").length() == 0
        if (noRows && (clip.getBoolean("analyzed") || prefix.samples == clip.getInt("samples"))) {
            drop += id
        } else if (silenceSamples(id, listOf(0 until prefix.samples)) && noRows) {
            drop += id
        }
        // Keep the prefix cursor for a retained file, so analysis of the rest starts at the same sample.
    }
    for ((clip, removed) in trim) {
        val id = clip.audioClipId()
        if (id in drop) continue
        val kept = clip.getJSONArray("utterances").objects().filterNot { it in removed }
        if (kept.isEmpty()) {
            drop += id
        } else {
            silenceSamples(id, removed.map { row -> row.getInt("start").let { it until it + row.getInt("length") } })
            val rows = JSONArray(kept)
            saveClip(JSONObject(clip.toString()).put("utterances", rows))
            clip.put("utterances", rows)
        }
    }
    val removedRecords = text.mapTo(HashSet()) { it.getString("recordId") }
    val empty = if (!removeEmptyConversations) emptySet() else {
        (clips.filter { it.audioClipId() in drop }.map { it.optString("conversation") } +
            text.map { it.getString("conversationId") }).toSet() -
            clips.filterNot { it.audioClipId() in drop }.map { it.optString("conversation") }.toSet() -
            transcripts().filterNot { it.getString("recordId") in removedRecords }
                .map { it.getString("conversationId") }.toSet()
    }
    erase(drop, { it.getString("id") in empty }, { it.getString("recordId") in removedRecords })
}
