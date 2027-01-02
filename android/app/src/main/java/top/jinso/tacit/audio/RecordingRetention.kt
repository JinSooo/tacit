package top.jinso.tacit.audio

import org.json.JSONObject
import java.util.UUID

// Stored only on the encrypted physical clip, never on a transcript or a conversation.
// A later clip joining the conversation gets neither the choice nor a transcription grant.
private const val KEEP = "keptOriginal"
internal const val PLAYBACK_ONLY = "playbackOnly"
internal val recordingGroupId = Regex("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")

internal fun JSONObject.keepOriginal(group: String?) {
    if (group == null) remove(KEEP)
    else put(KEEP, JSONObject().put("group", group).put("id", audioClipId())
        .put("start", getLong("start")).put("samples", getInt("samples"))
        .put("run", optString("captureRun")).put("session", optString("dailySession")).put("frame", optLong("cutFirst", -1)))
}

internal fun JSONObject.keptGroup(): String? {
    val marker = optJSONObject(KEEP) ?: return null
    if (marker.opt("id") != audioClipId() || (marker.opt("start") as? Number)?.toLong() != getLong("start") ||
        (marker.opt("samples") as? Number)?.toInt() != getInt("samples") ||
        marker.opt("run") != optString("captureRun") || marker.opt("session") != optString("dailySession") ||
        (marker.opt("frame") as? Number)?.toLong() != optLong("cutFirst", -1) ||
        !microphoneClip(this) || optBoolean("pendingImport")) return null
    val group = marker.opt("group") as? String ?: return null
    if (group == optString("dailySession") && (has("meeting") || has("callTranscription"))) return null
    return group.takeIf { it.matches(recordingGroupId) }
}

internal fun JSONObject.playbackOnly() = optBoolean(PLAYBACK_ONLY)

internal fun JSONObject.canPreviewUnpublished() =
    !has("textPrepared") && !has("emptyDailyText") || emptyDailyRecognition()

internal fun AudioStore.playable(id: String) = exists(id) || retainedForPlayback(id)

internal fun JSONObject.playbackDeadline(days: Int): Long? =
    if (keptGroup() != null) null else AudioPolicy.expiresAt(getLong("start"), days)

internal fun JSONObject.canProcessAt(now: Long, days: Int) =
    !playbackOnly() && !AudioPolicy.expired(getLong("start"), now, days)

/** The dialog carries identities, not audio, text or a time interval from which to guess ownership. */
internal data class RecordingPart(
    val id: String, val start: Long, val samples: Int, val scene: String, val run: String,
    val records: Set<String>, val group: String?, val playbackOnly: Boolean,
    val session: String, val frame: Long, val analyzed: Boolean, val previous: AudioContinuation?,
    val spans: List<RecordingSpan>, val interviewPreview: Boolean,
) {
    val playbackKey get() = "interview:$id"
    val duration get() = samples * 1000L / SAMPLE_RATE
}

internal data class RecordingSpan(
    val from: Int, val length: Int, val speaker: String, val root: String, val tail: AudioContinuation?,
)

internal data class RecordingReview(val parts: Set<RecordingPart>, val days: Int) {
    val start = parts.minOf { it.start }
    val end = parts.maxOf { it.start + it.samples * 1000L / SAMPLE_RATE }
    val group = parts.first().group
    val roots get() = parts.flatMapTo(linkedSetOf()) { it.records }
    val ids get() = parts.mapTo(linkedSetOf()) { it.id }
    fun recording(activeRun: String?, activeInterview: String?) = parts.any {
        activeInterview != null && it.session == activeInterview ||
            group != null && it.session == group && it.run == activeRun
    }
    fun removesAudio(now: Long) = parts.any { it.playbackOnly || AudioPolicy.expired(it.start, now, days) }
}

internal fun JSONObject.recordingPart() = RecordingPart(
    audioClipId(), getLong("start"), getInt("samples"), optString("conversation"), optString("captureRun"),
    getJSONArray("utterances").objects().mapNotNullTo(linkedSetOf()) {
        it.optString("record").takeIf(String::isNotEmpty)
    }, keptGroup(), playbackOnly(), optString("dailySession"), optLong("cutFirst", -1),
    optBoolean("analyzed"), audioContinuation("previousAudio"),
    getJSONArray("utterances").objects().map { line ->
        RecordingSpan(line.getInt("start"), line.getInt("length"), line.optString("speaker"),
            line.optString("record"), line.audioContinuation())
    },
    // Transcript playback keeps its existing line-level checks. Only a separately selected,
    // unpublished microphone block is eligible for this fallback, never a mix or a cut.
    keptGroup() == optString("dailySession") && optString("captureRun").isNotEmpty() &&
        !has("meeting") && !has("callTranscription") && !has("previousAudio") &&
        canPreviewUnpublished() &&
        !optBoolean("segmentSplit") && !isQuietReply() && getJSONArray("utterances").objects().none {
            it.has("record") || it.has("nextAudio") || it.has("text") || it.ownText().orEmpty().hasSpeechMask()
        },
)

internal fun EncryptedAudioStore.interviewSamples(part: RecordingPart): FloatArray? {
    if (!part.interviewPreview || !canChangeRetention() || !playable(part.id) ||
        clip(part.id)?.recordingPart() != part || !matchesCommittedRecording(RecordingReview(setOf(part), 0))) return null
    if (transcripts().any { row ->
            row.getString("clipId") == part.id ||
                row.getJSONArray("utterances").objects().any { it.audioContinuation()?.clipId == part.id }
        }) return null
    val samples = inspectPcm(part.id)
    if (samples.size == part.samples) return samples
    samples.fill(0f)
    return null
}

/** Even a recording waiting for models must have an independent way to undo a choice. */
internal fun AudioStore.keptRecordings(days: Int): List<RecordingReview> =
    clips().filter { it.keptGroup() != null }.groupBy { it.keptGroup() }.values.map { group ->
        RecordingReview(group.mapTo(linkedSetOf()) { it.recordingPart() }, days)
    }.sortedByDescending(RecordingReview::start)

/**
 * Resolve exactly one local scene. Reject a filtered subset, a shared physical block or
 * a missing continuation instead of keeping unrelated PCM that happens to be nearby.
 */
internal fun AudioStore.reviewRecording(
    roots: Set<String>, days: Int, now: Long, hasRecord: (String, String) -> Boolean,
): RecordingReview? {
    if (roots.isEmpty() || deletingClips.isNotEmpty()) return null
    val rows = transcripts()
    val selected = rows.filter { it.getString("recordId") in roots }
    val scene = selected.map { it.getString("conversationId") }.distinct().singleOrNull()
        ?.takeIf { it.isNotBlank() } ?: return null
    if (selected.size != roots.size || selected.map { it.getString("recordId") }.toSet() != roots ||
        rows.any { it.getString("conversationId") == scene && it.getString("recordId") !in roots }) return null
    val members = clipsOf(scene)
    val byId = members.associateBy { it.audioClipId() }
    if (byId.size != members.size || !byId.keys.containsAll(selected.map { it.getString("clipId") })) return null
    val byClip = selected.groupBy { it.getString("clipId") }
    val parts = linkedSetOf<RecordingPart>()
    for (clip in members) {
        val id = clip.audioClipId()
        if (!microphoneClip(clip) || clip.optBoolean("pendingImport") || !playable(id) ||
            clip.has(KEEP) && clip.keptGroup() == null ||
            clip.keptGroup() == null && !clip.canProcessAt(now, days)) return null
        val saved = byClip[id].orEmpty()
        if (saved.isEmpty()) {
            if (!clip.optBoolean("analyzed") || clip.getJSONArray("utterances").length() != 0 ||
                clip.continuationOwner(byId) == null) return null
        } else if (!publishedAudioClip(clip, saved, hasRecord) ||
            saved.any { it.getJSONArray("utterances").objects().any { line ->
                line.optString("text").hasSpeechMask() || line.has("nextAudio") &&
                    retainedContinuation(clip, line, byId, ::playable) == null
            } }) return null
        if (clip.has("previousAudio") && clip.continuationOwner(byId) == null) return null
        parts += clip.recordingPart()
    }
    if (parts.isEmpty() || parts.map { it.group }.distinct().size != 1) return null
    return RecordingReview(parts, days)
}

/** Call under the writer lock. A revoked, missing, replaced or newly expired selection cannot be promoted. */
internal fun EncryptedAudioStore.changeRecordingRetention(
    review: RecordingReview, days: Int, hasRecord: (String, String) -> Boolean,
    approvedRemoval: Boolean = false,
    commitIfCurrent: (() -> Boolean) -> Boolean = { it() },
    now: () -> Long = System::currentTimeMillis,
): Boolean = segmentExclusive {
    if (review.days != days || !canChangeRetention()) return@segmentExclusive false
    val release = review.group != null
    if (release) {
        if (review !in keptRecordings(days)) return@segmentExclusive false
    } else {
        if (reviewRecording(review.roots, days, now(), hasRecord) != review) return@segmentExclusive false
        // Existence is insufficient. Validate every committed file without promoting a backup.
        for (part in review.parts) {
            val samples = inspectPcm(part.id)
            try {
                if (samples.size != part.samples) return@segmentExclusive false
            } finally { samples.fill(0f) }
        }
    }
    val group = if (release) null else UUID.randomUUID().toString()
    val ids = review.ids
    val selected = clips().filter { it.audioClipId() in ids }
    if (selected.size != ids.size || !matchesCommittedRecording(review)) return@segmentExclusive false
    // Authenticate PCM first. Only the last permission check and index commit hold the Vault.
    val committed = commitIfCurrent {
        if (!canChangeRetention() || !release &&
            reviewRecording(review.roots, days, now(), hasRecord) != review) return@commitIfCurrent false
        val at = now()
        if (review.removesAudio(at) && (!release || !approvedRemoval)) return@commitIfCurrent false
        writeRetention(selected) { clip ->
            clip.keepOriginal(group)
            if (release && AudioPolicy.expired(clip.getLong("start"), at, days)) clip.put(PLAYBACK_ONLY, true)
        }
        true
    }
    if (committed && release) prune(days, now())
    committed
}
