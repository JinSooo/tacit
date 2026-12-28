package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject

/** Recheck the exact sheet selection under the same lock as erasure. The conversation
 * may grow while the dialog is open, and quiet or withdrawn clips can be hidden. */
internal fun AudioErasureStore.eraseConversationAudio(
    conversationId: String, confirmed: Set<String>, beforeErase: (Map<String, AudioContinuation>) -> Unit = {},
): DeleteConversationAudioResult {
    require(confirmed.isNotEmpty())
    val scene = AudioLedger(this).listConversations(only = conversationId).singleOrNull()
    val visible = scene?.untranscribedClipIds.orEmpty().toSet()
    val published = transcripts().mapNotNullTo(HashSet()) { it.optString("clipId").takeIf(confirmed::contains) }
    if (visible != confirmed || published.isNotEmpty()) {
        if (visible.isNotEmpty()) return DeleteConversationAudioResult.CHANGED
        val targets = clips().filter { it.audioClipId() in confirmed }
        for (clip in targets) {
            if (clip.getJSONArray("utterances").objects().any { it.optString("record").isNotEmpty() })
                published += clip.audioClipId()
        }
        return when {
            published == confirmed -> DeleteConversationAudioResult.ALREADY_TRANSCRIBED
            published.isEmpty() && targets.isEmpty() -> DeleteConversationAudioResult.NOT_FOUND
            else -> DeleteConversationAudioResult.CHANGED
        }
    }
    eraseSpeech(confirmed, emptyList(), wholeOwner = confirmed::contains,
        unpublishedConversation = conversationId, beforeErase = beforeErase)
    return DeleteConversationAudioResult.DELETED
}

/** A retry owns exactly the IDs in the durable request. It never selects a scene again. */
internal fun AudioErasureStore.resumeConfirmedSpeech(
    conversationId: String, confirmed: Set<String>, prefixes: Map<String, AudioContinuation>,
) {
    require(confirmed.isNotEmpty())
    check(transcripts().none { it.optString("clipId") in confirmed })
    for (clip in clips()) if (clip.audioClipId() in confirmed) {
        check(clip.getJSONArray("utterances").objects().none { it.optString("record").isNotEmpty() })
        // Legacy metadata can commit a prefix-only replacement before its head.
        // An analysis failure used the clip ID as a temporary conversation ID.
        val replaced = clip.audioClipId() == conversationId && clip.optString("conversation").isEmpty() &&
            clip.optBoolean("analyzed") && clip.audioRetryExhausted() && clip.has("previousAudio") &&
            clip.getJSONArray("utterances").length() == 0
        check(clip.transcriptionConversationId() == conversationId || replaced)
    }
    eraseSpeech(confirmed, emptyList(), wholeOwner = confirmed::contains,
        unpublishedConversation = conversationId, confirmedPrefixes = prefixes)
}

private fun AudioErasureStore.removeConfirmations(conversationId: String, ids: Set<String>) {
    val conversation = conversation(conversationId) ?: return
    val confirmed = conversation.optJSONArray("userConfirmedClips") ?: return
    val remaining = (0 until confirmed.length()).map { confirmed.getString(it) }.filterNot { it in ids }
    if (remaining.isEmpty()) conversation.remove("userConfirmedClips")
    else conversation.put("userConfirmedClips", JSONArray(remaining))
}

internal fun AudioErasureStore.eraseRecord(recordId: String, matchRef: (String) -> Boolean = { false }) =
    eraseRecords(setOf(recordId), matchRef)

/** No safe interval to erase. Unlike I/O failures, retrying cannot recreate missing metadata. */
internal class UnknownAudioRange(message: String) : IllegalStateException(message)

private fun checkRange(valid: Boolean) {
    if (!valid) throw UnknownAudioRange("Missing or inconsistent recording boundaries")
}

// A crash after the index commit but before the Vault acknowledgement leaves the link in
// place. Keep only a fingerprint with the encrypted replacement, never the deleted sentence.
private fun fragmentProof(record: String) = java.util.Base64.getEncoder().encodeToString(
    java.security.MessageDigest.getInstance("SHA-256").digest(record.encodeToByteArray()))

private fun JSONObject.wasScrubbed(record: String): Boolean {
    val proofs = optJSONArray("scrubbedFragments") ?: return false
    val proof = fragmentProof(record)
    return (0 until proofs.length()).any { proofs.getString(it) == proof }
}

/** The Vault can prove that a file is shared, never which samples belong to a fragment.
 * The file clock can also select a cut block when none of its records is in the requested period. */
private fun AudioErasureStore.checkFragmentClips(records: Set<String>, clips: Map<String, JSONObject>,
    byFileTime: Set<String> = emptySet()) {
    val expired = HashSet<String>()
    var missingOrigin = false
    val saved by lazy(LazyThreadSafetyMode.NONE) { transcripts().groupBy { it.getString("recordId") } }
    val unassigned by lazy(LazyThreadSafetyMode.NONE) { hasUnattributedPcm() }
    // Older queues retired the Vault link before erasing the audio. Recover the owner only
    // from a surviving row or proof. An unlinked request cannot authorize a whole-file erase.
    val split by lazy(LazyThreadSafetyMode.NONE) { clips.values.filter { it.optBoolean("segmentSplit") } }
    val links = fragmentClips().mapValues { (record, origin) ->
        origin ?: saved[record]?.singleOrNull()?.getString("clipId") ?: split.singleOrNull { clip ->
            clip.getJSONArray("utterances").objects().any { it.optString("record") == record } || clip.wasScrubbed(record)
        }?.audioClipId()
    }
    val selected = links.filterKeys { it in records }.values.filterNotNullTo(byFileTime.toHashSet())
    for ((record, id) in links) {
        if (record !in records && id !in selected && byFileTime.isEmpty()) continue
        val row = saved[record]?.singleOrNull()
        val owner = clips[id]
        if (owner != null && owner.optBoolean("segmentSplit")) {
            if (record !in records && id !in selected) continue
            // The marker says the block was cut. It cannot tell us whether a missing sibling
            // was scrubbed or lost. A stale index row also cannot vouch for an expired file.
            if (row != null || owner.getJSONArray("utterances").objects().any { it.optString("record") == record } ||
                owner.wasScrubbed(record)) continue
            if (hasStoredPcm(owner.audioClipId())) throw UnknownAudioRange("Missing rows for a shared fragment")
        }
        // The next block can outlive its owner. Neither an empty index nor an early
        // tombstone proves an unindexed file doesn't contain this fragment's tail.
        if (row == null && unassigned) throw UnknownAudioRange("Missing fragment boundaries")
        if (id == null) {
            if (record in records) {
                if (split.any { hasStoredPcm(it.audioClipId()) }) throw UnknownAudioRange("Unlinked shared fragment")
                missingOrigin = true
            }
            continue
        }
        if (record !in records && id !in byFileTime) continue
        if (hasStoredPcm(id)) throw UnknownAudioRange("Missing fragment metadata")
        expired += id
    }
    if (expired.isEmpty() && !missingOrigin) return
    val byOwner by lazy(LazyThreadSafetyMode.NONE) { transcripts().groupBy { it.getString("clipId") } }
    // Retention can remove the shared block a little earlier than its continuation. A cursor
    // alone cannot tell us which sibling owned that prefix, or whether a retry already erased it.
    for ((id, next) in clips) {
        val cursor = next.audioContinuation("previousAudio") ?: continue
        // Old activity queues can also lack the origin link. Check any surviving
        // continuation with a missing owner, without inferring which record to erase.
        val needsProof = cursor.clipId in expired || (missingOrigin && !hasStoredPcm(cursor.clipId))
        if (!needsProof || !hasStoredPcm(id)) continue
        val tail = AudioContinuation(id, cursor.samples)
        val claimed = byOwner[cursor.clipId].orEmpty().any { transcript ->
            transcript.getJSONArray("utterances").objects().any { it.audioContinuation() == tail }
        }
        if (!claimed) checkSilentPrefix(id, cursor.samples)
    }
}

private fun AudioErasureStore.checkSilentPrefix(id: String, samples: Int) {
    val data = inspectPcm(id)
    try {
        checkRange(samples in 1..data.size && (0 until samples).all { data[it] == 0f })
    } finally { data.fill(0f) }
}

/** The confirmation and deletion must agree on which fragments are safe to remove. */
internal class RecordErasure(val owners: Set<String>, val shared: Set<String>, val text: List<JSONObject>)

internal fun AudioErasureStore.planRecordErasure(recordIds: Set<String>, matchRef: (String) -> Boolean): RecordErasure {
    val transcripts = transcripts()
    val text = transcripts.filter { it.getString("recordId") in recordIds }
    val selectedText = text.groupBy { it.getString("clipId") }
    val owners = selectedText.keys.toHashSet()
    val clips = clips().associateBy { it.audioClipId() }
    checkFragmentClips(recordIds, clips)
    val shared = HashSet<String>()
    for ((id, clip) in clips) {
        val rows = clip.getJSONArray("utterances").objects()
        val split = clip.optBoolean("segmentSplit")
        if (id !in owners && !matchRef(id) && rows.none { it.optString("record") in recordIds }) continue
        // A cut gives several records the same physical origin. Even a matching source ref
        // on retry cannot authorize deleting a different fragment or its continuation.
        if (split) {
            checkFragmentRanges(clip, rows, recordIds, clips, selectedText[id].orEmpty())
            if (rows.any { it.optString("record") !in recordIds }) {
                owners -= id
                shared += id
                continue
            }
        }
        owners += id
    }
    // Even after expiry, two transcripts can still share an origin and just one can own a retained tail.
    // A surviving file without the matching rows is not evidence that the whole file may be removed.
    for (row in transcripts) {
        if (row.getString("recordId") in recordIds) continue
        val id = row.getString("clipId")
        if (id in owners && !hasStoredPcm(id)) owners -= id
        if (id !in clips) shared += id
    }
    return RecordErasure(owners, shared, text)
}

internal fun AudioErasureStore.eraseRecords(recordIds: Set<String>, matchRef: (String) -> Boolean) {
    val plan = planRecordErasure(recordIds, matchRef)
    fun selected(id: String) = id !in plan.shared && (id in plan.owners || matchRef(id))
    eraseSpeech(plan.owners, plan.text, wholeOwner = ::selected, requestedRecords = recordIds,
        selectRow = { clip, row -> clip.audioClipId() in plan.shared && row.optString("record") in recordIds },
    )
}

/** Legacy item and head writes can be interrupted between renames. A missing row alone proves nothing. */
private fun AudioErasureStore.checkPreviouslyScrubbed(clip: JSONObject, transcript: JSONObject) {
    val saved = transcript.getJSONArray("utterances").objects()
    checkRange(saved.isNotEmpty())
    val prefix = clip.audioContinuation("previousAudio")?.samples ?: 0
    val pcm = inspectPcm(clip.audioClipId())
    try {
        checkRange(pcm.size == clip.getInt("samples"))
        for (row in saved) {
            val from = row.getInt("start")
            val length = row.getInt("length")
            checkRange(from in prefix until pcm.size && length in 1..pcm.size - from)
            checkRange((from until from + length).all { pcm[it] == 0f })
            val tail = row.audioContinuation() ?: continue
            if (!hasStoredPcm(tail.clipId)) continue
            checkSilentPrefix(tail.clipId, tail.samples)
        }
    } finally { pcm.fill(0f) }
}

/** Check both ends before erasing either one. An ambiguous mapping must remain retryable. */
private fun AudioErasureStore.checkFragmentRanges(clip: JSONObject, rows: List<JSONObject>, ids: Set<String>,
    clips: Map<String, JSONObject>, text: List<JSONObject>) {
    val (removed, kept) = rows.partition { it.optString("record") in ids }
    val prefix = clip.audioContinuation("previousAudio")?.samples ?: 0
    val samples = clip.getInt("samples")
    for (transcript in text) {
        val saved = transcript.getJSONArray("utterances").objects()
        val live = removed.filter { it.optString("record") == transcript.getString("recordId") }
        if (live.isEmpty()) checkPreviouslyScrubbed(clip, transcript)
        else checkRange(live.size == saved.size && live.zip(saved).all { (row, original) ->
            row.getInt("start") == original.getInt("start") && row.getInt("length") == original.getInt("length") &&
                row.audioContinuation() == original.audioContinuation()
        })
    }
    for (row in removed) {
        val from = row.getInt("start")
        val length = row.getInt("length")
        checkRange(from in prefix until samples && length in 1..samples - from)
        checkRange(kept.none { it.getLong("start") < from + length && it.getLong("start") + it.getInt("length") > from })
        val tail = row.audioContinuation() ?: continue
        val next = clips[tail.clipId] ?: continue // The owner's authenticated row still identifies an unindexed tail.
        checkRange(validContinuation(clip, row, next) &&
            next.getJSONArray("utterances").objects().none { it.getInt("start") < tail.samples })
    }
}

private class RemoteSpeech(
    val clips: List<JSONObject>, val text: List<JSONObject>, val owners: Set<String>, val wholeOwner: (String) -> Boolean,
)

private fun AudioErasureStore.remoteSpeech(refs: Set<String>, wireRef: (String) -> String): RemoteSpeech {
    // A cut retires the original source ref. Its replacement records have their own refs.
    val clips = clips()
    val split = clips.filter { it.optBoolean("segmentSplit") }.mapTo(HashSet()) { it.audioClipId() }
    fun source(id: String) = id !in split && wireRef(id) in refs
    fun matches(row: JSONObject, clipId: String, conversation: String) =
        row.optString(conversation) in refs || source(clipId)
    val text = transcripts().filter { matches(it, it.getString("clipId"), "conversationId") }
    val owners = text.mapTo(HashSet()) { it.getString("clipId") }
    clips.filter { matches(it, it.audioClipId(), "conversation") }.mapTo(owners) { it.audioClipId() }
    return RemoteSpeech(clips, text, owners) { it in owners || source(it) }
}

// A backup must check the same owners and both continuation directions as erasure.
// Retention can remove the entire first file while its last sentence still spans the next one.
internal fun AudioErasureStore.hasRemoteSpeech(refs: Set<String>, wireRef: (String) -> String): Boolean {
    if (refs.isEmpty()) return false
    val selected = remoteSpeech(refs, wireRef)
    if (selected.owners.any(::hasStoredPcm)) return true
    val tails = buildMap {
        collectTails(selected.clips, selected.text, selected.owners, selected.wholeOwner)
    }
    return tails.keys.any(::hasStoredPcm)
}

private fun MutableMap<String, AudioContinuation>.collectTails(
    clips: List<JSONObject>, text: List<JSONObject>, owners: Set<String>, wholeOwner: (String) -> Boolean,
) {
    // A transcript can survive its PCM. Its tail may still be retained after its owner expired.
    for (transcript in text) for (row in transcript.optJSONArray("utterances")?.objects().orEmpty()) {
        row.audioContinuation()?.let { claimPrefix(transcript.getString("clipId"), it) }
    }
    for (clip in clips) {
        val id = clip.audioClipId()
        if (id !in owners) continue
        for (row in clip.getJSONArray("utterances").objects()) {
            row.audioContinuation()?.let { claimPrefix(id, it) }
        }
    }
    // A reverse cursor can commit before the owner's live row.
    for (clip in clips) {
        val id = clip.audioClipId()
        if (id in owners || id in this) continue
        val prefix = clip.audioContinuation("previousAudio") ?: continue
        if (wholeOwner(prefix.clipId)) put(id, prefix)
    }
}

internal fun AudioErasureStore.eraseRemoteRecords(
    refs: Set<String>, beforeErase: () -> Unit = {}, wireRef: (String) -> String,
) {
    if (refs.isEmpty()) return beforeErase()
    val selected = remoteSpeech(refs, wireRef)
    val owners = selected.owners
    val published = selected.text.mapTo(HashSet()) { it.getString("clipId") }
    // A source replay for a published clip must never consume a preceding unpublished sentence.
    // An explicitly deleted draft-only file still withdraws the local words recognized from it.
    val drafts = selected.clips.filter {
        it.audioClipId() in owners && it.audioClipId() !in published && it.getJSONArray("utterances").length() == 0 &&
            !it.optBoolean("textPrepared") && it.audioStage() != AudioStage.PUBLISHED
    }.mapTo(HashSet()) { it.audioClipId() }
    eraseSpeech(owners, selected.text, selected.wholeOwner, draftFiles = drafts, beforeErase = { beforeErase() })
}

internal fun AudioErasureStore.erasePeriod(from: Long, until: Long, publishedIds: Set<String> = emptySet(),
    matchRef: (String) -> Boolean = { false }, beforeErase: () -> Unit = {}) {
    if (from >= until) return
    fun touches(start: Long, end: Long) = start < until && end > from
    // History covers the whole publication, even when speech stops well before the file ends.
    val byId = clips().associateBy { it.audioClipId() }
    val noiseTails = HashSet<String>()
    val (text, retained) = transcripts().partition { saved ->
        if (saved.getString("recordId") in publishedIds) return@partition true
        if (!touches(saved.getLong("start"), saved.getLong("end"))) return@partition false
        // audioPublication never extends a record for punctuation. Older indexes still include this tail.
        val id = saved.getString("clipId")
        val clip = byId[id] ?: return@partition true
        if (clip.audioEnd() > from || clip.optBoolean("segmentSplit")) return@partition true
        val tail = saved.optJSONArray("utterances")?.objects()?.singleOrNull { it.has("nextAudio") }
        if (tail == null || tail.isNull("text") || publishedUtteranceText(tail) != null) return@partition true
        noiseTails += id
        false
    }
    val records = text.mapTo(publishedIds.toHashSet()) { it.getString("recordId") }
    val owners = HashSet<String>()
    for ((id, saved) in text.groupBy { it.getString("clipId") }) {
        val clip = byId[id]
        if (clip == null) check(!hasStoredPcm(id)) { "Missing recording metadata" }
        else if (clip.optBoolean("segmentSplit")) {
            checkFragmentRanges(clip, clip.getJSONArray("utterances").objects(), records, byId, saved)
        } else if (clip.getJSONArray("utterances").length() == 0) {
            // A window in the tail can miss the primary file. The selected unsplit publication
            // still identifies it even when there is no longer a live row for selectRow.
            owners += id
        }
    }
    fun selected(clip: JSONObject, row: JSONObject): Boolean {
        if (row.optString("record") in records) return true
        if (clip.audioClipId() in noiseTails) return false
        val start = clip.getLong("start")
        val offset = row.getInt("start")
        return touches(start + offset * 1000L / SAMPLE_RATE, start + (offset + row.spokenSamples()) * 1000L / SAMPLE_RATE)
    }
    // publishClip persists the draft before publishing to history. A crash in between leaves no record on its rows.
    // A retired physical ref can never authorize deleting the replacement fragments.
    for ((id, clip) in byId) {
        if (clip.optBoolean("textPrepared") && !clip.optBoolean("segmentSplit") && matchRef(id)) owners += id
    }
    // File time selects the unindexed recording, not the earlier sentence that may end in it.
    val byFileTime = unindexedBetween(from, until, matchRef)
    checkFragmentClips(records, byId, byFileTime)
    owners += byFileTime
    val boundaries = HashMap<String, IntRange>()
    val savedByClip = retained.groupBy { it.getString("clipId") }
    for (clip in clipsBetween(from, until)) {
        val id = clip.audioClipId()
        val rows = clip.getJSONArray("utterances").objects()
        val missingRows = rows.isEmpty() && id in savedByClip
        // A pending block has no sentences yet. If its clock extends past confirmation,
        // erase just the selected PCM, even when a save won the race with the deletion.
        val growing = rows.isEmpty() && !clip.optBoolean("analyzed") && clip.audioEnd() > until
        if (!missingRows && !growing && rows.all { selected(clip, it) }) {
            owners += id
        } else {
            if (missingRows) for (saved in savedByClip.getValue(id)) {
                val original = saved.getJSONArray("utterances").objects()
                check(original.isNotEmpty() && original.none { selected(clip, it) })
            }
            // Scrub gaps too. A selected transcript can start before this window or run into another file.
            val start = clip.getLong("start")
            val first = if (from <= start) 0 else ((from - start) * SAMPLE_RATE / 1000).toInt()
            val end = if (until >= clip.audioEnd()) clip.getInt("samples") else ((until - start) * SAMPLE_RATE / 1000).toInt()
            boundaries[id] = first until end
        }
    }
    eraseSpeech(owners, text, wholeOwner = { it in owners }, selectRow = ::selected,
        removeEmptyConversations = true, boundaries = boundaries, byFileTime = byFileTime,
        noiseTails = noiseTails, requestedRecords = records, beforeErase = { beforeErase() })
}

private fun MutableMap<String, AudioContinuation>.claimPrefix(source: String, tail: AudioContinuation) {
    check(source != tail.clipId && tail.samples > 0)
    val prefix = AudioContinuation(source, tail.samples)
    val existing = put(tail.clipId, prefix)
    check(existing == null || existing == prefix) { "Conflicting audio continuations" }
}

private fun JSONObject.checkPublishedSuffix(prefix: Int) {
    val rows = optJSONArray("utterances")?.objects().orEmpty()
    checkRange(rows.isNotEmpty() && rows.none { it.getInt("start") < prefix })
}

/** A prefix cursor outlives its speech. Require the owner's matching live or published row. */
private fun AudioErasureStore.retainedPrefixes(
    byId: Map<String, JSONObject>, owners: Set<String>, selected: (JSONObject, JSONObject) -> Boolean,
    removedRecords: Set<String>, byFileTime: Set<String>, draftFiles: Set<String>, noiseTails: Set<String>,
): Map<String, AudioContinuation> {
    if (owners.isEmpty()) return emptyMap()
    return buildMap {
        fun keep(source: String, row: JSONObject) {
            if (source in noiseTails) return
            val tail = row.audioContinuation() ?: return
            if (tail.clipId !in owners || !hasStoredPcm(source) || !hasStoredPcm(tail.clipId)) return
            val next = byId[tail.clipId]
            val owner = byId[source]
            if (next == null) {
                if (tail.clipId !in byFileTime || owner == null) throw UnknownAudioRange("Missing recording metadata")
                val start = row.getInt("start")
                checkRange(start >= 0 && row.getInt("length") in 1..owner.getInt("samples") &&
                    start.toLong() + row.getInt("length") == owner.getInt("samples").toLong())
            } else {
                if (owner != null) checkRange(validContinuation(owner, row, next))
                else checkRange(next.audioContinuation("previousAudio") == AudioContinuation(source, tail.samples))
                checkRange(tail.samples in 1..next.getInt("samples") &&
                    next.getJSONArray("utterances").objects().none { it.getInt("start") < tail.samples })
            }
            claimPrefix(source, tail)
        }
        for (clip in byId.values) {
            if (clip.audioClipId() in owners) continue
            for (row in clip.getJSONArray("utterances").objects()) {
                val tail = row.audioContinuation() ?: continue
                if (tail.clipId !in owners || selected(clip, row)) continue
                if (!row.has("record") && row.ownTextTail() in draftFiles) {
                    checkRange(validContinuation(clip, row, byId.getValue(tail.clipId)))
                    continue
                }
                keep(clip.audioClipId(), row)
            }
        }
        // A damaged clip index can lose the owner or an utterance without losing its transcript.
        for (saved in transcripts()) {
            if (saved.getString("recordId") in removedRecords) continue
            val source = saved.getString("clipId")
            if (source in owners) {
                // A sibling may be awaiting the head write of an earlier deletion. Never discard live samples.
                if (hasStoredPcm(source)) {
                    val clip = byId[source] ?: throw UnknownAudioRange("Incomplete fragment metadata")
                    checkRange(clip.optBoolean("segmentSplit"))
                    checkPreviouslyScrubbed(clip, saved)
                }
                continue
            }
            for (row in saved.optJSONArray("utterances")?.objects().orEmpty()) keep(source, row)
        }
    }
}

/**
 * Audio-only retention and space reclamation never enter here. Explicit deletion scrubs both PCM ranges,
 * before forgetting the transcript or the metadata needed to retry the operation.
 */
private fun AudioErasureStore.eraseSpeech(
    wholeClips: Set<String>,
    text: List<JSONObject>,
    wholeOwner: (String) -> Boolean,
    selectRow: (JSONObject, JSONObject) -> Boolean = { _, _ -> false },
    removeEmptyConversations: Boolean = false,
    draftFiles: Set<String> = emptySet(),
    unpublishedConversation: String? = null,
    boundaries: Map<String, IntRange> = emptyMap(),
    byFileTime: Set<String> = emptySet(),
    noiseTails: Set<String> = emptySet(),
    requestedRecords: Set<String> = emptySet(),
    confirmedPrefixes: Map<String, AudioContinuation>? = null,
    beforeErase: (Map<String, AudioContinuation>) -> Unit = {},
) {
    val clips = clips()
    val owners = wholeClips.toMutableSet()
    // A window can start in a continuation. If this retires the preceding block's last
    // utterance, decide whether its own prefix must survive before removing any files.
    val trim = clips.filter { it.audioClipId() !in owners }.mapNotNull { clip ->
        val rows = clip.getJSONArray("utterances").objects()
        val removed = rows.filter { selectRow(clip, it) }
        when {
            removed.isNotEmpty() && removed.size == rows.size -> { owners += clip.audioClipId(); null }
            removed.isNotEmpty() || clip.audioClipId() in boundaries -> clip to removed.toSet()
            else -> null
        }
    }
    val removedRecords = text.mapTo(HashSet()) { it.getString("recordId") }
    val byId = clips.associateBy { it.audioClipId() }
    val preservedPrefixes = retainedPrefixes(byId, owners, selectRow, removedRecords, byFileTime, draftFiles, noiseTails)
    val tails = buildMap {
        // Only the owner's row may identify an unindexed continuation. Retention
        // can remove that row between the confirmed request and a later retry.
        if (confirmedPrefixes != null) putAll(confirmedPrefixes)
        for ((clip, rows) in trim) for (row in rows) {
            row.audioContinuation()?.let { claimPrefix(clip.audioClipId(), it) }
        }
        collectTails(clips, text, owners, wholeOwner)
    }
    if (confirmedPrefixes != null) checkRange(tails == confirmedPrefixes)
    check(tails.keys.none { it in preservedPrefixes })
    for (saved in text) {
        val prefix = preservedPrefixes[saved.getString("clipId")] ?: continue
        saved.checkPublishedSuffix(prefix.samples)
    }
    for (id in owners + boundaries.keys) {
        val previous = byId[id]?.audioContinuation("previousAudio") ?: continue
        if (id !in owners && boundaries.getValue(id).first >= previous.samples) continue
        if (id in preservedPrefixes || id in tails || previous.clipId in owners || previous.clipId in noiseTails ||
            !hasStoredPcm(id) || !hasStoredPcm(previous.clipId)) continue
        // A cursor alone may be stale after a split, or the owner's metadata may be missing.
        // An already scrubbed prefix can go with the file. A live one must wait for recovery.
        val owner = byId[previous.clipId] ?: throw UnknownAudioRange("Missing continuation owner")
        if (id in draftFiles && owner.getJSONArray("utterances").objects().any { it.ownTextTail() == id }) continue
        checkSilentPrefix(id, previous.samples)
    }
    // A committed backup can be unsafe to restore even when every row looks valid.
    // Only files needing a partial rewrite must be readable. Whole-file erasure still
    // works on a damaged recording. Cache lengths, never the decrypted samples.
    val lengths = HashMap<String, Int>()
    fun verifiedLength(id: String): Int = lengths.getOrPut(id) {
        val data = inspectPcm(id)
        try {
            val declared = byId[id]?.getInt("samples")
            checkRange(declared == null || declared == data.size)
            data.size
        } finally { data.fill(0f) }
    }
    for ((id, prefix) in preservedPrefixes) checkRange(prefix.samples in 1..verifiedLength(id))
    val erasePrefixes = planContinuationErasure(byId, owners, tails, removedRecords, ::verifiedLength)
    val ranges = trim.associate { (clip, removed) ->
        val id = clip.audioClipId()
        val length = verifiedLength(id)
        val selected = removed.map { row -> row.getInt("start").let { it until it + row.getInt("length") } } +
            listOfNotNull(boundaries[id])
        checkRange(selected.all { !it.isEmpty() && it.first >= 0 && it.last < length })
        id to selected
    }
    // No queued samples, journals or gap notices may be dropped until both ends of every
    // continuation have passed the same checks as the files we are about to remove.
    // A shared file can hold either the end of selected speech or the end
    // of a sentence the user kept. Both boundaries matter during recovery.
    beforeErase(if (unpublishedConversation == null) tails else tails + preservedPrefixes)
    val drop = erasePrefixes() + (owners - preservedPrefixes.keys)
    // Keep live rows intact until the replacements and the transcript removals commit together.
    val rewritten = linkedMapOf<String, JSONObject>()
    val published = text.mapTo(HashSet()) { it.getString("clipId") }
    for ((id, incoming) in preservedPrefixes) {
        val clip = byId[id]
        val prefix = incoming.samples
        val samples = lengths.getValue(id)
        if (prefix < samples) silenceSamples(id, listOf(prefix until samples))
        if (clip == null) continue
        // Older publications can have only a record on the live row or only a transcript in the head.
        // Preserve the existing ASR completion flag when removing that last proof, even across a replay.
        val prepared = id in published || clip.getJSONArray("utterances").objects().any { it.has("record") }
        rewritten[id] = JSONObject(clip.toString()).put("utterances", JSONArray()).put("analyzed", true)
            .apply { if (prepared) put("textPrepared", true) }
    }
    for ((clip, removed) in trim) {
        val id = clip.audioClipId()
        if (id in drop) continue
        val kept = clip.getJSONArray("utterances").objects().filterNot { it in removed }
        silenceSamples(id, ranges.getValue(id))
        if (removed.isEmpty()) continue
        rewritten[id] = JSONObject(clip.toString()).put("utterances", JSONArray(kept))
    }
    for (clip in clips) {
        val id = clip.audioClipId()
        if (id in drop) continue
        // A retained sentence can refer to a removed file. Detach its nested rows before clearing the draft.
        val retained = rewritten[id] ?: clip
        if (retained.getJSONArray("utterances").objects().none { it.ownTextTail() in drop }) continue
        val copy = JSONObject(retained.toString())
        copy.getJSONArray("utterances").objects().filter { it.ownTextTail() in drop }.forEach { it.dropOwnText() }
        rewritten[id] = copy
    }
    for ((id, replacement) in rewritten) {
        if (requestedRecords.isEmpty() || !replacement.optBoolean("segmentSplit")) continue
        val erased = byId.getValue(id).getJSONArray("utterances").objects()
            .mapTo(hashSetOf()) { it.optString("record") }.intersect(requestedRecords)
        if (erased.isEmpty()) continue
        val proofs = replacement.optJSONArray("scrubbedFragments") ?: JSONArray()
        for (record in erased) proofs.put(fragmentProof(record))
        replacement.put("scrubbedFragments", proofs)
    }
    val empty = if (unpublishedConversation != null) {
        val retained = clips.any { it.audioClipId() !in drop && it.optString("conversation") == unpublishedConversation }
        if (!retained && transcriptsOf(unpublishedConversation).isEmpty()) setOf(unpublishedConversation) else {
            removeConfirmations(unpublishedConversation, drop + owners)
            emptySet()
        }
    } else if (!removeEmptyConversations) emptySet() else {
        (clips.filter { it.audioClipId() in drop }.map { it.optString("conversation") } +
            text.map { it.getString("conversationId") }).toSet() -
            clips.filterNot { it.audioClipId() in drop }.map { it.optString("conversation") }.toSet() -
            transcripts().filterNot { it.getString("recordId") in removedRecords }
                .map { it.getString("conversationId") }.toSet()
    }
    if (unpublishedConversation != null) {
        eraseScene(unpublishedConversation, drop, unpublishedConversation in empty, rewritten.values.toList())
    } else {
        erase(drop, { it.getString("id") in empty }, { it.getString("recordId") in removedRecords },
            rewritten = rewritten.values.toList())
    }
}

private fun AudioErasureStore.planContinuationErasure(
    clips: Map<String, JSONObject>,
    dropping: Set<String>,
    prefixes: Map<String, AudioContinuation>,
    removedRecords: Set<String>,
    verifiedLength: (String) -> Int,
): () -> Set<String> {
    if (prefixes.isEmpty()) return { emptySet() }
    val retainedText = transcripts().filter { it.getString("clipId") in prefixes && it.getString("recordId") !in removedRecords }
        .groupBy { it.getString("clipId") }
    val drop = LinkedHashSet<String>()
    val scrub = LinkedHashMap<String, Int>()
    val discardIfSilent = HashSet<String>()
    for ((id, prefix) in prefixes) {
        if (id in dropping || !hasStoredPcm(id)) continue
        for (text in retainedText[id].orEmpty()) text.checkPublishedSuffix(prefix.samples)
        // A damaged metadata file can be absent. The authenticated owner's row still locates its tail.
        val clip = clips[id]
        if (clip != null) {
            checkRange(clip.audioContinuation("previousAudio") == prefix)
            clips[prefix.clipId]?.let { checkRange(continuousAudio(it, clip)) }
            val samples = clip.getInt("samples")
            val rows = clip.getJSONArray("utterances").objects()
            checkRange(prefix.samples in 1..samples && rows.none { it.getInt("start") < prefix.samples })
            if (rows.isEmpty() && id !in retainedText) {
                if (clip.getBoolean("analyzed") || prefix.samples == samples) {
                    drop += id
                    continue
                }
                discardIfSilent += id
            }
        }
        // Keep the cursor so later analysis resumes after the scrubbed prefix.
        checkRange(prefix.samples in 1..verifiedLength(id))
        scrub[id] = prefix.samples
    }
    return {
        for ((id, count) in scrub) {
            if (silenceSamples(id, listOf(0 until count)) && id in discardIfSilent) drop += id
        }
        drop
    }
}
