package top.jinso.tacit.audio

import org.json.JSONObject
import kotlin.math.abs

// A detached reply has no playback/consent link to either block. This many samples at
// the beginning of the successor were moved, not merely skipped by one detector run.
internal const val QUIET_PREFIX = "quietPrefix"

internal fun JSONObject.quietPrefix(): Int {
    if (!has(QUIET_PREFIX)) return 0
    return getInt(QUIET_PREFIX).also { if (it !in 1..getInt("samples")) throw CorruptAudioFile() }
}

/** Both the in-flight analysis and the committed index must agree on this boundary. */
internal fun JSONObject.canShareQuietBoundary(next: JSONObject): Boolean {
    fun fresh(clip: JSONObject) = clip.reviewQuietReplies() && !clip.getBoolean("analyzed") &&
        clip.getJSONArray("utterances").length() == 0 && !clip.has("conversation")
    return fresh(this) && fresh(next) && !next.has("previousAudio") && !next.has(QUIET_PREFIX) &&
        continuousAudio(this, next) && audioClipId() != next.audioClipId() &&
        optString(CAPTURE_DURING_ERASURE) == next.optString(CAPTURE_DURING_ERASURE) &&
        has("cutFirst") == next.has("cutFirst") &&
        (!has("cutFirst") || getLong("cutFirst") + getInt("samples") == next.getLong("cutFirst"))
}

// QuietReplies permits a two-second word, a 200 ms margin and short internal
// pauses. Never feed a second whole file to the optional models.
internal const val QUIET_LOOKAHEAD = 3 * SAMPLE_RATE

// A cut can land in a fricative or between two very quiet syllables. Look up
// to two detector frames on each side. This authorizes looking ahead only:
// the original spectral, VAD and music checks still decide the whole reply.
private const val EDGE_SAMPLES = 2 * VAD_FRAME_SAMPLES

internal fun FloatArray.quietEdge(atEnd: Boolean): Boolean {
    val count = minOf(size, EDGE_SAMPLES)
    val start = if (atEnd) size - count else 0
    var energy = 0f
    var peak = 0f
    for (i in start until start + count) {
        val sample = this[i]
        peak = maxOf(peak, abs(sample))
        energy += sample * sample
    }
    // Silence, a solitary impulse and a loud neighbour supply no context.
    return peak <= .0625f && energy > peak * peak
}

/** Don't hold every live block for stationary background noise. Look for a rise
 * above the lower eighth of the recent room levels, without invoking another model. */
internal fun FloatArray.mayEndMidReply(): Boolean {
    if (!quietEdge(atEnd = true)) return false
    val frames = minOf(size, QUIET_LOOKAHEAD) / EDGE_SAMPLES
    if (frames < 2) return true
    fun power(end: Int): Float {
        var sum = 0f
        for (i in end - EDGE_SAMPLES until end) sum += this[i] * this[i]
        return sum
    }
    val edge = power(size)
    var quieter = 0
    for (frame in 1 until frames) {
        if (power(size - frame * EDGE_SAMPLES) * 1.8f < edge && ++quieter > frames / 8) return true
    }
    return false
}
