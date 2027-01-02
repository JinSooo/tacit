package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import kotlin.math.abs

/** Only the live daily writer (or its authenticated journal) can opt a new block into detection. */
internal const val REVIEW_QUIET = "reviewQuietReplies"
internal const val QUIET_REPLY = "quietReply"

internal fun JSONObject.reviewQuietReplies() = optBoolean(REVIEW_QUIET) && microphoneClip(this) &&
    optString("dailySession").isNotEmpty() && optString("captureRun").isNotEmpty() &&
    !has("meeting") && !has("callTranscription") && !has("callWarning") &&
    !optBoolean("pendingImport") && !optBoolean("segmentSplit") && !has("textPrepared") && !isQuietReply()

internal fun JSONObject.isQuietReply() = optBoolean(QUIET_REPLY)

/** Each reply is its own whole, playable selection. No neighbouring samples, voice or consent are inherited. */
internal class QuietClip(source: JSONObject, val range: IntRange) {
    val id = UUID.randomUUID().toString()
    val conversation = JSONObject().put("id", UUID.randomUUID().toString())
        .put("labels", JSONObject()).put("quietOwner", id)
    val clip = JSONObject().put("id", id).put(QUIET_REPLY, true)
        .put("conversation", conversation.getString("id"))
        .put("start", source.getLong("start") + range.first * 1000L / SAMPLE_RATE)
        .put("samples", range.count()).put("analyzed", true)
        .put("utterances", JSONArray().put(JSONObject()
            .put("start", 0).put("length", range.count()).put("speaker", "").put("done", false)))
        .apply {
            put("captureRun", source.getString("captureRun"))
            if (source.has("cutFirst")) put("cutFirst", source.getLong("cutFirst") + range.first)
            // The split moves exactly this portion of a chosen take to its own file.
            source.keptGroup()?.let { keepOriginal(it) }
            source.optString(CAPTURE_DURING_ERASURE).takeIf(String::isNotEmpty)?.let { put(CAPTURE_DURING_ERASURE, it) }
        }
}

internal fun JSONObject.wholeQuietReply(): Boolean {
    if (!isQuietReply() || !optBoolean("analyzed") || has("previousAudio") || has("meeting") ||
        has("callTranscription") || !microphoneClip(this)) return false
    val rows = optJSONArray("utterances") ?: return false
    if (rows.length() != 1) return false
    val row = rows.getJSONObject(0)
    return !row.has("nextAudio") && row.optString("speaker").isEmpty() && row.getInt("start") == 0 &&
        row.getInt("length") == getInt("samples") && getInt("samples") > 0
}

/** Never clip an invalid result into a different answer or reclaim a filtered VAD interval. */
internal fun SpeechEngine.reviewQuietBlock(pcm: FloatArray, occupied: List<IntRange>): List<IntRange> {
    if (pcm.isEmpty()) return emptyList()
    if (occupied.any { it.isEmpty() || it.first < 0 || it.last >= pcm.size }) return emptyList()
    val protected = occupied.distinct().sortedBy { it.first }
    val replies = quietReplies(pcm, protected).sortedBy { it.first }
    val accepted = mutableListOf<IntRange>()
    for (range in replies) {
        if (range.isEmpty() || range.first < 0 || range.last >= pcm.size || range.count() < SAMPLE_RATE / 1000 ||
            range.first <= (accepted.lastOrNull()?.last ?: -1) ||
            occupied.any { it.first <= range.last && range.first <= it.last }) continue
        if (range.any { pcm[it] != 0f }) accepted += range
    }
    return accepted
}

/** Playback copy only. A single bounded gain preserves dynamics and never changes system volume or the stored PCM. */
internal fun FloatArray.raiseQuietPlayback() {
    var peak = 0f
    for (sample in this) peak = maxOf(peak, abs(sample))
    if (peak > 0f && peak < .25f) {
        val gain = minOf(128f, .25f / peak)
        for (i in indices) this[i] *= gain
    }
}

// Speech can start in the last word of a quiet phrase. If the voice never
// paused at the detector boundary, keep its onset with that phrase instead
// of decoding just the first syllable as another answer. A vetoed interval
// (e.g. music) cannot own an onset, nor can a voice in another file.
internal fun FloatArray.joinsSpeech(reply: IntRange, speech: IntRange): Boolean {
    val edge = speech.first
    if (reply.last + 1 != edge || reply.count() < VAD_FRAME_SAMPLES || speech.count() < VAD_FRAME_SAMPLES ||
        speech.last >= size) return false
    val half = VAD_FRAME_SAMPLES / 2
    val quantum = half / (32768f * 32768f)
    // Four adjacent 16 ms slices must carry signal across the join. A brief
    // pause at either edge keeps the preceding answer independently selectable.
    var peak = 0f
    for (i in reply) peak = maxOf(peak, abs(this[i]))
    val threshold = maxOf(quantum, peak * peak * half / 16384f)
    for (offset in -2..1) {
        val start = edge + offset * half
        var power = 0f
        for (i in start until start + half) power += this[i] * this[i]
        if (!power.isFinite() || power <= threshold) return false
    }
    return true
}

// Playback, the transcript clock and erasure cover the whole audible phrase.
// The voiceprint, automatic upload and presence counters use only the original
// speech interval. Invalid metadata must never silently expand those bounds.
internal const val QUIET_LEAD = "quietLead"
internal fun JSONObject.quietLead(): Int {
    if (!has(QUIET_LEAD)) return 0
    val lead = getInt(QUIET_LEAD)
    if (lead !in 1 until getInt("length")) throw CorruptAudioFile()
    return lead
}

internal fun JSONObject.detectedLength() = getInt("length") - quietLead()

/** Long digital silence biased short replies toward unrelated words in auto-language mode.
 * Keep ten 32 ms frames on each side. Never trim a nonzero sample or the saved/playable recording. */
internal fun SpeechEngine.decodeSelectedReply(samples: FloatArray): SpeechRecognition {
    val margin = 10 * VAD_FRAME_SAMPLES
    val first = samples.indexOfFirst { it != 0f }
    if (first < 0) return SpeechRecognition("")
    val from = maxOf(0, first - margin)
    val end = minOf(samples.size, samples.indexOfLast { it != 0f } + 1 + margin)
    if (from == 0 && end == samples.size) return recognizeSelectedOnDevice(samples)
    val decoded = samples.copyOfRange(from, end)
    return try { recognizeSelectedOnDevice(decoded) } finally { decoded.fill(0f) }
}
