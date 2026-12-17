package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject

/** Removes retained untranscribed clips of a conversation and any continuations they own. */
internal fun AudioErasureStore.eraseConversationAudio(conversationId: String): DeleteConversationAudioResult {
    val hasTranscripts = transcriptsOf(conversationId).isNotEmpty()
    val clips = clips().associateBy { it.audioClipId() }
    val selected = clips.values.filter { clip ->
        val rows = clip.getJSONArray("utterances").objects()
        clip.transcriptionConversationId() == conversationId && rows.none { it.has("record") } &&
            (rows.isNotEmpty() || clip.continuationOwner(clips)?.getJSONArray("utterances")?.objects().orEmpty()
                .none { it.audioContinuation()?.clipId == clip.audioClipId() && it.has("record") })
    }.mapTo(LinkedHashSet()) { it.audioClipId() }
    if (selected.isEmpty()) {
        return if (hasTranscripts) DeleteConversationAudioResult.ALREADY_TRANSCRIBED
        else DeleteConversationAudioResult.NOT_FOUND
    }
    val tails = buildMap {
        for (id in selected) for (row in clips.getValue(id).getJSONArray("utterances").objects()) {
            row.audioContinuation()?.let { put(it.clipId, AudioContinuation(id, it.samples)) }
        }
    }
    // Remove newly found tail-only files before the selected clips that identify them on retry.
    val drop = eraseContinuationPrefixes(clips.values, selected, tails) + selected
    if (hasTranscripts) {
        conversation(conversationId)
            ?.let { conv ->
                val confirmed = conv.optJSONArray("userConfirmedClips")
                if (confirmed != null) {
                    val remaining = (0 until confirmed.length()).map { confirmed.getString(it) }
                        .filterNot { it in drop }
                    if (remaining.isEmpty()) conv.remove("userConfirmedClips")
                    else conv.put("userConfirmedClips", JSONArray(remaining))
                }
            }
    }
    erase(
        clipIds = drop,
        removeConversation = { !hasTranscripts && it.getString("id") == conversationId },
        removeTranscript = { false },
    )
    return DeleteConversationAudioResult.DELETED
}

internal fun AudioErasureStore.eraseRecord(recordId: String, matchRef: (String) -> Boolean = { false }) =
    eraseRecords(setOf(recordId), matchRef)

internal fun AudioErasureStore.eraseRecords(recordIds: Set<String>, matchRef: (String) -> Boolean) {
    val text = transcripts().filter { it.getString("recordId") in recordIds }
    val owners = text.mapTo(HashSet()) { it.getString("clipId") }
    val clips = clips()
    clips.filter { clip ->
        matchRef(clip.audioClipId()) ||
            clip.getJSONArray("utterances").objects().any { it.optString("record") in recordIds }
    }.mapTo(owners) { it.audioClipId() }
    fun selected(id: String) = id in owners || matchRef(id)
    // A clip can start with the end of an earlier, unselected utterance. Keep just that prefix.
    val preservedPrefixes = clips.mapNotNull { clip ->
        val id = clip.audioClipId()
        val previous = clip.audioContinuation("previousAudio")
        if (id in owners && previous != null && !selected(previous.clipId) && exists(previous.clipId) && exists(id)) {
            id to previous.samples
        } else null
    }.toMap()
    eraseSpeech(owners, text, wholeOwner = ::selected, preservedPrefixes = preservedPrefixes)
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
    val owners = clipsBetween(from, until).mapTo(HashSet()) { it.audioClipId() }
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
    preservedPrefixes: Map<String, Int> = emptyMap(),
) {
    val clips = clips()
    val drop = (owners - preservedPrefixes.keys).toMutableSet()
    val trim = clips.filter { it.audioClipId() !in owners }.mapNotNull { clip ->
        val rows = clip.getJSONArray("utterances").objects().filter { rowsInPeriod(clip, it) }
        if (rows.isEmpty()) null else clip to rows.toSet()
    }
    val tails = buildMap {
        for ((clip, rows) in trim) for (row in rows) {
            row.audioContinuation()?.let { put(it.clipId, AudioContinuation(clip.audioClipId(), it.samples)) }
        }
        // A transcript can survive its PCM. Its tail may still be retained after its owner expired.
        for (transcript in text) for (row in transcript.optJSONArray("utterances")?.objects().orEmpty()) {
            row.audioContinuation()?.let { put(it.clipId, AudioContinuation(transcript.getString("clipId"), it.samples)) }
        }
        for (clip in clips) {
            val id = clip.audioClipId()
            if (id !in owners) continue
            for (row in clip.getJSONArray("utterances").objects()) {
                row.audioContinuation()?.let { put(it.clipId, AudioContinuation(id, it.samples)) }
            }
        }
    }
    drop += eraseContinuationPrefixes(clips, owners, tails, wholeOwner)
    for (clip in clips) {
        val id = clip.audioClipId()
        val prefix = preservedPrefixes[id] ?: continue
        val samples = clip.getInt("samples")
        require(prefix in 1..samples)
        if (prefix < samples) silenceSamples(id, listOf(prefix until samples))
        val retained = JSONObject(clip.toString()).put("utterances", JSONArray()).put("analyzed", true)
        saveClip(retained)
        clip.put("utterances", JSONArray()).put("analyzed", true)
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
    for (clip in clips) {
        if (clip.audioClipId() in drop) continue
        // A kept sentence can have run on into a deleted file. Its words go before that file does.
        val reaching = clip.getJSONArray("utterances").objects().filter { row -> row.ownTextTail() in drop }
        if (reaching.isEmpty()) continue
        reaching.forEach { it.dropOwnText() }
        saveClip(clip)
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

private fun AudioErasureStore.eraseContinuationPrefixes(
    clips: Iterable<JSONObject>,
    dropping: Set<String>,
    tails: Map<String, AudioContinuation>,
    wholeOwner: (String) -> Boolean = { false },
): Set<String> {
    val drop = LinkedHashSet<String>()
    val indexed = HashSet<String>()
    for (clip in clips) {
        val id = clip.audioClipId()
        indexed += id
        if (id in dropping) continue
        val prefix = clip.audioContinuation("previousAudio") ?: continue
        if (prefix != tails[id] && !wholeOwner(prefix.clipId)) continue
        val samples = clip.getInt("samples")
        require(prefix.samples in 1..samples)
        val noRows = clip.getJSONArray("utterances").length() == 0
        if (noRows && (clip.getBoolean("analyzed") || prefix.samples == samples)) {
            drop += id
        } else if (silenceSamples(id, listOf(0 until prefix.samples)) && noRows) {
            drop += id
        }
        // Keep the prefix cursor for a retained file, so analysis of the rest starts at the same sample.
    }
    // A damaged metadata item can be absent from the index while its PCM is still retained.
    // The authenticated owner's row still identifies which samples the explicit deletion must remove.
    for ((id, prefix) in tails) {
        if (id !in indexed && id !in dropping && exists(id)) silenceSamples(id, listOf(0 until prefix.samples))
    }
    return drop
}
