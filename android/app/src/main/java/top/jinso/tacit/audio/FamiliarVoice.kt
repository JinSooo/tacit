package top.jinso.tacit.audio

import top.jinso.tacit.core.numberedParticipant

/** The signed-in owner's confirmation and automatic transcription never consult this list. */
internal object FamiliarVoice {
    const val minimum = 6 * SAMPLE_RATE
    const val maximum = 12 * SAMPLE_RATE
    const val searchStartsAt = 7

    // The vault already sorts by source time. Keep that order for both levels.
    fun directory(rows: List<VoiceRow>, query: String): Map<String, List<VoiceRow>> {
        val needle = query.trim().lowercase()
        return rows.filter { needle.isEmpty() || needle in it.name.lowercase() }.groupBy { it.name }
    }

    fun selection(anchor: Int, frames: List<Int>): List<Pair<Int, Int>> {
        if ((frames.getOrNull(anchor) ?: 0) < SAMPLE_RATE / 2) return emptyList()
        var remaining = maximum
        val selected = mutableListOf<Pair<Int, Int>>()
        for (distance in frames.indices) {
            val indices = if (distance == 0) intArrayOf(anchor) else intArrayOf(anchor - distance, anchor + distance)
            for (index in indices) {
                val length = frames.getOrNull(index) ?: continue
                if (length < SAMPLE_RATE / 2) continue
                val count = minOf(length, remaining)
                selected += index to count
                remaining -= count
                if (maximum - remaining >= minimum) return selected.sortedBy { it.first }
            }
        }
        return emptyList()
    }

    fun unit(vector: FloatArray): FloatArray? =
        if (vector.size == 512) runCatching { AudioPolicy.unit(vector) }.getOrNull() else null

    fun closest(vector: FloatArray, entries: List<VoiceEntry>): VoiceEntry? {
        val query = unit(vector) ?: return null
        val scores = mutableMapOf<String, Pair<Double, VoiceEntry>>()
        for (entry in entries) {
            val reference = unit(entry.vector) ?: continue
            val score = AudioPolicy.cosine(query, reference)
            if (score > (scores[entry.name]?.first ?: -2.0)) scores[entry.name] = score to entry
        }
        val sorted = scores.values.sortedByDescending { it.first }
        val (top, winner) = sorted.firstOrNull() ?: return null
        return winner.takeIf { top >= 0.66 && (sorted.size == 1 || top - sorted[1].first >= 0.20) }
    }

    fun source(root: String, original: String, detail: TranscriptDetail, anchor: Int, now: Long): VoiceSource? {
        val raw = original.lines()
        val number = raw.getOrNull(anchor)?.let(::numberedParticipant) ?: return null
        val rendered = detail.body.lines()
        if (rendered.size != raw.size || original.hasSpeechMask()) return null
        val frames = raw.mapIndexed { i, text ->
            val retained = detail.audio[i] ?: return@mapIndexed 0
            if (retained.quiet || retained.audio.recordId != root ||
                retained.processingExpiresAt?.let { it <= now } == true ||
                numberedParticipant(text) != number || numberedParticipant(rendered[i]) != number) return@mapIndexed 0
            val part = retained.audio
            part.endSample - part.startSample + (part.continuation?.samples ?: 0)
        }
        val parts = selection(anchor, frames).map { (index, length) ->
            VoicePart(detail.audio.getValue(index).audio, length)
        }
        if (parts.isEmpty() || parts.any { it.clip.clipId != parts.first().clip.clipId }) return null
        return VoiceSource(root, number, anchor, parts)
    }
}

internal data class VoicePart(val clip: TranscriptAudio, val count: Int)
internal data class VoiceSource(val root: String, val participant: String, val anchor: Int, val parts: List<VoicePart>) {
    val seconds get() = parts.sumOf { it.count } / SAMPLE_RATE
    val key get() = "comparison:$root:$anchor"
}
internal class PreparedVoice(val source: VoiceSource, val vector: FloatArray)
internal class VoiceEntry(
    val id: String, val root: String, val participant: String, val anchor: Int,
    val start: Long, val name: String, val vector: FloatArray,
)
internal data class VoiceRow(val id: String, val name: String, val start: Long, val source: VoiceSource?)
internal data class VoiceReview(val source: VoiceSource, val saved: Boolean, val match: VoiceRow?, val canBrowse: Boolean = false)
