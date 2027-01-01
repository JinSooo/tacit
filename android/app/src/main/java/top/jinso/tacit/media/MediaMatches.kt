package top.jinso.tacit.media

import java.text.Normalizer
import kotlin.math.abs

/** Only literal overlaps. Matches are computed from the current readable text and never stored. */
internal data class SharedWords(val phrase: String, val frame: Int, val speech: Int, val frameAtMs: Long)
private val runs = Regex("""[\p{IsHan}]{4,}|[a-z][a-z0-9-]+(?:[ \t]+[a-z0-9-]+)*""")
private val whitespace = Regex("""[ \t]+""")

private fun terms(value: String) = sequence {
    for (part in runs.findAll(Normalizer.normalize(value, Normalizer.Form.NFKC).lowercase())) {
        val token = part.value
        if (token[0] !in 'a'..'z') {
            val chars = token.codePoints().toArray()
            for (index in 0..chars.size - 4) yield(String(chars, index, 4))
        } else {
            var previous = ""
            for (word in token.split(whitespace)) {
                if (word.length >= 5 && word.any(Char::isDigit)) yield(word)
                if (previous.isNotEmpty() && previous.length + word.length >= 7) yield("$previous $word")
                previous = word
            }
        }
    }
}

// All terms on a line share its observations. Never stretch a caption over an unsampled gap.
private class FrameLine(val cue: Int, val times: List<Long>) {
    fun closest(at: Long): Long {
        val found = times.binarySearch(at)
        if (found >= 0) return at
        val after = -found - 1
        if (after == 0) return times.first()
        if (after == times.size) return times.last()
        val early = times[after - 1]
        val late = times[after]
        return if (at - early <= late - at) early else late
    }
}

/** An external list is accepted only from the linked conversation the user has open. */
internal fun sharedWords(cues: List<MediaCue>, linkedSpeech: List<String>? = null): List<SharedWords> {
    val frames = mutableMapOf<String, MutableList<FrameLine>>()
    for (index in cues.indices.filter { cues[it].kind == CueKind.OCR }.sortedBy { cues[it].atMs }) {
        val cue = cues[index]
        for ((line, text) in cue.text.lineSequence().withIndex()) {
            val times = cue.lineTimesMs.getOrNull(line).orEmpty().ifEmpty { listOf(cue.atMs) }
            val frame = FrameLine(index, times)
            for (term in terms(text)) {
                val hits = frames[term]
                if (hits != null) {
                    if (hits.last() !== frame) hits.add(frame)
                } else if (frames.size < 25_000) frames[term] = mutableListOf(frame)
            }
        }
    }
    if (frames.isEmpty()) return emptyList()
    val result = mutableListOf<SharedWords>()
    for (index in linkedSpeech?.indices ?: cues.indices) {
        if (linkedSpeech == null && cues[index].kind != CueKind.SPEECH) continue
        for (term in terms(linkedSpeech?.get(index) ?: cues[index].text)) {
            val hits = frames[term] ?: continue
            if (result.any { it.phrase == term }) continue
            val at = if (linkedSpeech == null) cues[index].atMs else null
            var best: SharedWords? = null
            var distance = 15_000L
            for (hit in hits) {
                val time = if (at == null) hit.times.first() else hit.closest(at)
                val delta = if (at == null) 0L else abs(time - at)
                if (delta > distance || (delta == distance && best != null && time >= best.frameAtMs)) continue
                best = SharedWords(term, hit.cue, index, time)
                distance = delta
                if (distance == 0L) break
            }
            result += best ?: continue
            break
        }
        if (result.size == 8) break
    }
    return result
}
