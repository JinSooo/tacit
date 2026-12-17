package top.jinso.tacit.audio

internal const val VAD_FRAME_SAMPLES = 512
internal const val MIN_VOICE_SAMPLES = SAMPLE_RATE / 2
// Sherpa's 5 s soft limit raises the detection threshold. A frame-aligned hard limit
// is a backstop for speech that never falls below it; ordinary spans still end on silence.
internal const val MAX_OPEN_VOICE_SAMPLES = 20 * SAMPLE_RATE
private const val VAD_LOOKBACK = SAMPLE_RATE
private const val VAD_WARM_UP_FRAMES = 16
private const val VAD_REPLAY = (MIN_VOICE_SAMPLES / VAD_FRAME_SAMPLES + 2) * VAD_FRAME_SAMPLES

internal data class DetectedSpeech(val start: Long, val samples: FloatArray)

internal interface SpeechDetector {
    val speaking: Boolean
    fun accept(frame: FloatArray)
    fun next(): DetectedSpeech?
    fun reset()
    fun flush()
    /** Whether [pcm] ends in silence, with no sentence still open or just beginning. Independent of [accept]. */
    fun endsQuietly(pcm: FloatArray): Boolean = false
}

/** Frame assembly and sample coordinates are independent of encrypted file boundaries. */
internal class StreamingSpeech(private val detector: SpeechDetector) : AutoCloseable {
    private val frame = FloatArray(VAD_FRAME_SAMPLES)
    private var filled = 0
    private var processed = 0L
    private var origin = 0L
    private var splitAt = 0L
    private var openAt: Long? = null
    val settledBefore: Long get() = (openAt ?: processed) - VAD_LOOKBACK

    init {
        detector.reset()
        // Cold, the model misses up to 170 ms of a sentence that begins together with the audio. Half a second
        // of silence first keeps its opening sound.
        repeat(VAD_WARM_UP_FRAMES) { detector.accept(frame) }
        origin = -VAD_WARM_UP_FRAMES * VAD_FRAME_SAMPLES.toLong()
    }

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
                forceBoundary(onSpeech)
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

    private fun forceBoundary(onSpeech: (DetectedSpeech) -> Unit) {
        detector.flush()
        var replay: FloatArray? = null
        try {
            emit(processed) { span ->
                // Warm up only after an artificial split. This lets a continuous tail
                // shorter than the natural minimum form a span without decoding old samples twice.
                if (span.start + span.samples.size == processed && span.samples.size >= VAD_REPLAY) {
                    replay = span.samples.copyOfRange(span.samples.size - VAD_REPLAY, span.samples.size)
                }
                onSpeech(span)
            }
            detector.reset()
            splitAt = processed
            val context = replay
            origin = processed - (context?.size ?: 0)
            if (context != null) {
                for (offset in context.indices step frame.size) {
                    context.copyInto(frame, 0, offset, offset + frame.size)
                    detector.accept(frame)
                }
                emit(processed, onSpeech)
            }
            openAt = processed.takeIf { detector.speaking }
        } finally { replay?.fill(0f) }
    }

    private fun emit(realEnd: Long, onSpeech: (DetectedSpeech) -> Unit) {
        while (true) {
            val segment = detector.next() ?: break
            val detected = origin + segment.start
            val start = maxOf(detected, splitAt)
            val end = minOf(detected + segment.samples.size, realEnd)
            try {
                val continued = detected < splitAt
                if (end <= start || (!continued && end - start < MIN_VOICE_SAMPLES)) continue
                val samples = if (start == detected && end == detected + segment.samples.size) segment.samples
                    else segment.samples.copyOfRange((start - detected).toInt(), (end - detected).toInt())
                try { onSpeech(DetectedSpeech(start, samples)) } finally { samples.fill(0f) }
            } finally { segment.samples.fill(0f) }
        }
    }

    override fun close() { frame.fill(0f) }
}
