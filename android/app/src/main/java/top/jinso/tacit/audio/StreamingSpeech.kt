package top.jinso.tacit.audio

internal const val VAD_FRAME_SAMPLES = 512
internal const val MIN_VOICE_SAMPLES = SAMPLE_RATE / 2
// Sherpa's 5 s soft limit raises the detection threshold. A frame-aligned hard limit
// is a backstop for speech that never falls below it; ordinary spans still end on silence.
internal const val MAX_OPEN_VOICE_SAMPLES = 20 * SAMPLE_RATE
private const val VAD_LOOKBACK = SAMPLE_RATE

internal data class DetectedSpeech(val start: Long, val samples: FloatArray)

internal interface SpeechDetector {
    val speaking: Boolean
    fun accept(frame: FloatArray)
    fun next(): DetectedSpeech?
    fun reset()
    fun flush()
}

/** Frame assembly and sample coordinates are independent of encrypted file boundaries. */
internal class StreamingSpeech(private val detector: SpeechDetector) : AutoCloseable {
    private val frame = FloatArray(VAD_FRAME_SAMPLES)
    private var filled = 0
    private var processed = 0L
    private var origin = 0L
    private var openAt: Long? = null
    val settledBefore: Long get() = (openAt ?: processed) - VAD_LOOKBACK

    init { detector.reset() }

    fun accept(pcm: FloatArray, from: Int, until: Int, onSpeech: (DetectedSpeech) -> Unit) {
        var offset = from
        while (offset < until) {
            val take = minOf(frame.size - filled, until - offset)
            pcm.copyInto(frame, filled, offset, offset + take)
            filled += take
            offset += take
            if (filled != frame.size) continue
            feed(processed + frame.size, onSpeech)
            filled = 0
            if (openAt?.let { processed - it >= MAX_OPEN_VOICE_SAMPLES } == true) {
                detector.flush()
                emit(processed, onSpeech)
                detector.reset()
                origin = processed
                openAt = null
            }
        }
    }

    /** End of the retained run, or a live tail whose wait expired. */
    fun finish(onSpeech: (DetectedSpeech) -> Unit) {
        val end = processed + filled
        if (filled != 0) {
            frame.fill(0f, filled)
            feed(end, onSpeech)
        }
        detector.flush()
        emit(end, onSpeech)
    }

    private fun feed(realEnd: Long, onSpeech: (DetectedSpeech) -> Unit) {
        detector.accept(frame)
        processed += frame.size
        emit(realEnd, onSpeech)
        openAt = if (detector.speaking) openAt ?: processed else null
    }

    private fun emit(realEnd: Long, onSpeech: (DetectedSpeech) -> Unit) {
        while (true) {
            val segment = detector.next() ?: break
            val start = origin + segment.start
            val length = minOf(segment.samples.size.toLong(), realEnd - start).toInt()
            try {
                if (length < MIN_VOICE_SAMPLES) continue
                val samples = if (length == segment.samples.size) segment.samples else segment.samples.copyOf(length)
                try { onSpeech(DetectedSpeech(start, samples)) } finally { samples.fill(0f) }
            } finally { segment.samples.fill(0f) }
        }
    }

    override fun close() { frame.fill(0f) }
}
