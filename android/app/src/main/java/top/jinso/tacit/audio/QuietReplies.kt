package top.jinso.tacit.audio

import kotlin.math.abs

/**
 * A second look at gaps in one 16 kHz microphone block. Only the returned, inclusive
 * sample offsets survive this call. No embedding, transcript or detector PCM escapes.
 */
internal object QuietReplies {
    private const val FRAME = VAD_FRAME_SAMPLES
    private const val LEAD = 3 * SAMPLE_RATE / 4
    private const val TAIL = SAMPLE_RATE / 5
    private const val MAX_WORD = 2 * SAMPLE_RATE
    private const val QUANTIZATION = FRAME / (32768f * 32768f)

    fun find(samples: FloatArray, occupied: List<IntRange>, detect: (FloatArray) -> List<IntRange>,
             tags: (FloatArray) -> Map<Int, Float>?): List<IntRange> {
        if (!AudioPolicy.canTag(samples.size)) return emptyList()
        val search = Search(samples, detect, tags)
        // Merge on the fly, including overlapping or partially out-of-block continuations.
        var cursor = 0
        try {
            for (range in occupied.sortedBy { it.first }) {
                if (range.isEmpty() || range.last < cursor || range.first >= samples.size) continue
                search.gap(cursor, range.first)
                cursor = minOf(samples.lastIndex, range.last) + 1
            }
            search.gap(cursor, samples.size)
        } catch (failure: LinkageError) {
            // A partial list is unsafe: committing it can consume the only copy of later replies.
            throw IllegalStateException("Quiet speech analysis interrupted", failure)
        }
        return search.replies
    }

    private class Search(val pcm: FloatArray, val detect: (FloatArray) -> List<IntRange>,
                         val tags: (FloatArray) -> Map<Int, Float>?) {
        val replies = mutableListOf<IntRange>()
        // Per block, including misses and half-frame retries. Do not replay an entire
        // 30 s block through a second VAD or classify every sound in a busy room.
        private var windows = 8
        private var probeSamples = 8 * SAMPLE_RATE
        private var classifications = 4

        fun gap(from: Int, until: Int) {
            if (until - from < 3 * FRAME || windows == 0 || classifications == 0) return
            val count = (until - from + FRAME - 1) / FRAME
            val power = FloatArray(count)
            val voiced = BooleanArray(count)
            var first = 0
            for (i in 0 until count) {
                val start = from + i * FRAME
                val end = minOf(until, start + FRAME)
                var energy = 0f
                var adjacent = 0f
                var previous = 0f
                var peak = 0f
                for (j in start until end) {
                    val x = pcm[j]
                    peak = maxOf(peak, abs(x))
                    energy += x * x
                    adjacent += previous * x
                    previous = x
                }
                // A loud frame or a single dominant click cannot set the gain, the
                // estimated background or the playback margin of a nearby reply.
                if (!peak.isFinite() || peak > .0625f || (energy > QUANTIZATION && 2 * peak * peak > energy)) {
                    span(from, until, first, i, power, voiced)
                    first = i + 1
                    if (windows == 0 || classifications == 0) return
                } else {
                    power[i] = energy
                    voiced[i] = adjacent > .5f * energy
                }
            }
            span(from, until, first, count, power, voiced)
        }

        private fun span(from: Int, until: Int, first: Int, end: Int, power: FloatArray, voiced: BooleanArray) {
            if (end - first < 3) return
            val levels = power.copyOfRange(first, end)
            levels.sort()
            // Match the low-percentile reference of the phone's reply detector.
            // Low contrast still needs independent, persistent spectral evidence.
            val floor = levels[levels.size / 8]
            if (levels.last() <= maxOf(QUANTIZATION, 2 * floor)) return
            // Keep edges above half a PCM step RMS. Require a full step across
            // the voiced frames together, independent of the 32 ms frame grid.
            val threshold = maxOf(QUANTIZATION / 4, 1.8f * floor)
            var i = first
            var left = from + first * FRAME
            val right = minOf(until, from + end * FRAME)
            while (i < end && windows > 0 && classifications > 0 && probeSamples >= 3 * FRAME) {
                if (power[i] <= threshold) { i++; continue }
                val start = i
                var last = i
                var high = 0f
                var correlated = 0
                var voicedPower = 0f
                // Keep syllables together across short dips. Require the movement
                // and correlation in this group, not somewhere else in the block.
                while (i < end && i - last <= 8) {
                    if (power[i] > threshold) {
                        last = i
                        high = maxOf(high, power[i])
                        if (voiced[i]) {
                            correlated++
                            voicedPower += power[i]
                        }
                    }
                    i++
                }
                val onset = from + start * FRAME
                val stop = minOf(right, from + (last + 1) * FRAME)
                if (correlated >= 3 && voicedPower > QUANTIZATION * correlated &&
                    high > 2 * floor && stop - onset <= MAX_WORD) {
                    // Only a complete, isolated short recording may acquire synthetic
                    // context. A clipped edge next to an existing voice may not.
                    val whole = left == 0 && right == pcm.size && pcm.size <= MAX_WORD && i == end
                    val lo = if (whole) 0 else maxOf(left, onset - LEAD)
                    val hi = if (whole) right else minOf(right, stop + TAIL)
                    if (AudioPolicy.canTag(hi - lo)) {
                        windows--
                        consider(lo until hi, onset until stop, floor, high)
                    }
                }
                // A preceding rejected sound must not supply the next word's evidence.
                left = stop + TAIL
            }
        }

        private fun consider(window: IntRange, active: IntRange, floor: Float, high: Float) {
            val room = QuietRoom.analyze(pcm, window, active, floor, high) ?: return
            val distinct = high > 4 * floor
            val whole = window.first == 0 && window.last == pcm.lastIndex && pcm.size <= MAX_WORD
            val original = pcm.copyOfRange(window.first, window.last + 1)
            var filtered: FloatArray? = null
            try {
                normalize(original)
                val lead = if (whole) 12 * FRAME else 0
                val tail = if (whole) 4 * FRAME else 0
                fun confirmed(copy: FloatArray, shift: Int): Boolean {
                    val prefix = lead + shift
                    val size = prefix + copy.size + tail
                    val cost = (size + FRAME - 1) / FRAME * FRAME
                    if (cost > probeSamples) return false
                    probeSamples -= cost
                    val probe = FloatArray(size)
                    copy.copyInto(probe, prefix)
                    return try {
                        detect(probe).any { voice ->
                            val first = maxOf(prefix, voice.first)
                            val last = minOf(prefix + copy.lastIndex, voice.last)
                            first <= last && room.supports((first - prefix)..(last - prefix))
                        }
                    } finally { probe.fill(0f) }
                }
                // Filter only a miss or a low-contrast word with a measured
                // background. The classifier always hears the unfiltered interval.
                if (!distinct || !confirmed(original, 0)) {
                    filtered = room.filtered(pcm, window)?.also(::normalize)
                    if (filtered == null && !distinct) return
                    val heard = filtered != null && confirmed(filtered, 0)
                    if (!heard && !confirmed(filtered ?: original, FRAME / 2)) return
                }
                classifications--
                val result = tags(original) ?: return
                if (result.isNotEmpty() && result.values.all { it in 0f..1f } && !AudioPolicy.music(result)) {
                    replies += window
                }
            } finally {
                original.fill(0f)
                filtered?.fill(0f)
            }
        }
    }

    private fun normalize(copy: FloatArray) {
        var peak = 0f
        for (x in copy) peak = maxOf(peak, abs(x))
        if (peak > 0f) {
            val gain = .375f / peak
            for (i in copy.indices) copy[i] *= gain
        }
    }
}
