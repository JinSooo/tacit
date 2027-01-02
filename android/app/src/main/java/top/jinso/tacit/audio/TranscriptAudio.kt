package top.jinso.tacit.audio

import org.json.JSONObject

internal fun String.hasSpeechMask() = "[已脱敏" in this || contains("[redacted", ignoreCase = true)

internal data class TranscriptAudio(
    val recordId: String,
    val clipId: String,
    val utterance: Int,
    val startSample: Int,
    val endSample: Int,
    val continuation: AudioContinuation? = null,
) {
    val key: String get() = "transcript:$recordId:$clipId:$utterance"
    fun usesClip(matches: (String) -> Boolean) = matches(clipId) || continuation?.let { matches(it.clipId) } == true
}

internal data class RetainedUtterance(
    val audio: TranscriptAudio, val expiresAt: Long?, val quiet: Boolean = false,
    val processingExpiresAt: Long? = expiresAt,
)

internal data class TranscriptParticipant(val conversationId: String, val number: Int)
internal data class TranscriptDetail(
    val body: String,
    val audio: Map<Int, RetainedUtterance> = emptyMap(),
    val participants: Map<Int, TranscriptParticipant> = emptyMap(),
    val spokenAt: Map<Int, Long> = emptyMap(),
    val relisten: Map<Int, String?> = emptyMap(),
)

internal fun retainedTranscriptAudio(
    clip: JSONObject,
    transcript: JSONObject,
    days: Int,
    now: Long,
    exists: (String) -> Boolean,
    hasLocalRecord: (String, String) -> Boolean,
    findClip: (String) -> JSONObject? = { null },
    playback: Boolean = false,
): Map<Int, RetainedUtterance> {
    fun available(part: JSONObject) = part.canProcessAt(now, days) || playback && part.keptGroup() != null
    val clipId = clip.getString("id")
    val clipStart = clip.getLong("start")
    if (transcript.getString("clipId") != clipId || !available(clip) ||
        !exists(clipId) || !publishedAudioClip(clipForRecord(clip, transcript), listOf(transcript), hasLocalRecord)) return emptyMap()
    val ordinaryDeadline = if (clip.playbackOnly()) Long.MIN_VALUE else AudioPolicy.expiresAt(clipStart, days)
    val recordId = transcript.getString("recordId")
    val samples = clip.getInt("samples")
    val rows = transcript.getJSONArray("utterances").objects()
    val ranges = rows.map { row ->
        val from = row.getInt("start")
        val length = row.getInt("length")
        if (from !in 0 until samples || length !in 1..(samples - from)) return emptyMap()
        from until (from + length)
    }
    return buildMap {
        rows.forEachIndexed { index, row ->
            val text = row.optString("text")
            if (text.none(Char::isLetterOrDigit) || text.hasSpeechMask()) return@forEachIndexed
            val range = ranges[index]
            // A diarization overlap can contain a different speaker or a redacted line. Never replay the overlap.
            val overlapping = ranges.withIndex().filter { (other, span) ->
                other != index && span.first <= range.last && range.first <= span.last
            }
            if (overlapping.isNotEmpty()) return@forEachIndexed
            val tail = row.audioContinuation()
            var deadline = if (playback) clip.playbackDeadline(days) else ordinaryDeadline
            if (tail != null) {
                val next = findClip(tail.clipId) ?: return@forEachIndexed
                if (!exists(tail.clipId) || !available(next) ||
                    !validContinuation(clip, row, next) ||
                    next.getJSONArray("utterances").objects().any { it.getInt("start") < tail.samples }) {
                    return@forEachIndexed
                }
                if (playback) next.playbackDeadline(days)?.let { deadline = minOf(deadline ?: it, it) }
            }
            val audio = TranscriptAudio(recordId, clipId, index, range.first, range.last + 1, tail)
            put(index, RetainedUtterance(audio, deadline, clip.isQuietReply(), ordinaryDeadline))
        }
    }
}


// A cut can leave multiple roots in one physical block. Check the exact rows of this root.
private fun clipForRecord(clip: JSONObject, transcript: JSONObject): JSONObject {
    if (!clip.optBoolean("segmentSplit")) return clip
    val rows = clip.getJSONArray("utterances").objects().filter { it.optString("record") == transcript.getString("recordId") }
    return JSONObject(clip, clip.keys().asSequence().toList().toTypedArray()).put("utterances", org.json.JSONArray(rows))
}
