package top.jinso.tacit.audio

import org.json.JSONObject

/** The rest of an utterance lives at the start of the next encrypted PCM file. */
internal data class AudioContinuation(val clipId: String, val samples: Int) {
    fun json() = JSONObject().put("clipId", clipId).put("samples", samples)
}

internal fun JSONObject.audioContinuation(key: String = "nextAudio"): AudioContinuation? =
    optJSONObject(key)?.let { AudioContinuation(it.getString("clipId"), it.getInt("samples")) }

internal fun continuousAudio(first: JSONObject, second: JSONObject): Boolean =
    first.optString("captureRun").let { it.isNotEmpty() && it == second.optString("captureRun") } &&
        first.optString("meeting") == second.optString("meeting") &&
        first.getInt("samples") == SAMPLE_RATE * AUDIO_CLIP_SECONDS &&
        first.audioEnd() == second.getLong("start")

internal fun JSONObject.spokenSamples(): Int = getInt("length") + (audioContinuation()?.samples ?: 0)

internal fun JSONObject.audioClipId(): String = getString("id")

internal fun validContinuation(owner: JSONObject, row: JSONObject, next: JSONObject): Boolean {
    val tail = row.audioContinuation() ?: return false
    return next.audioClipId() == tail.clipId && continuousAudio(owner, next) &&
        row.getInt("start") + row.getInt("length") == owner.getInt("samples") &&
        tail.samples in 1..next.getInt("samples") &&
        next.audioContinuation("previousAudio") == AudioContinuation(owner.audioClipId(), tail.samples)
}

/** A staged prefix remains consumed after its owner is lost, but never replaces missing PCM. */
internal fun JSONObject.continuationOwner(clips: Map<String, JSONObject>): JSONObject? {
    val previous = audioContinuation("previousAudio") ?: return null
    val owner = clips[previous.clipId] ?: return null
    return owner.takeIf {
        it.getJSONArray("utterances").objects().any { row -> validContinuation(it, row, this) }
    }
}

/** Caller holds the audio lock and has verified every range is still retained. */
internal fun AudioStore.joinAudio(primary: FloatArray, from: Int, until: Int, tail: AudioContinuation?): FloatArray {
    require(from in 0 until primary.size && until in (from + 1)..primary.size)
    if (tail == null) return primary.copyOfRange(from, until)
    val next = pcm(tail.clipId)
    return try {
        require(tail.samples in 1..next.size)
        FloatArray(until - from + tail.samples).also {
            primary.copyInto(it, 0, from, until)
            next.copyInto(it, until - from, 0, tail.samples)
        }
    } finally { next.fill(0f) }
}

internal fun audioTailDeadline(clip: JSONObject, activeRun: String?, elapsed: Long): Long? {
    if (activeRun == null || clip.optString("captureRun") != activeRun || !clip.has("captureElapsed")) return null
    // One file's capture time plus a small allowance for the native read and encrypted write.
    val deadline = clip.getLong("captureElapsed") + (AUDIO_CLIP_SECONDS + 1) * 1000L
    return deadline.takeIf { elapsed < it }
}
