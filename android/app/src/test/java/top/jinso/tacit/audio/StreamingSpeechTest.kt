package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Test

internal class SampleSpeechDetector(private val onsetSamples: Int = 1, private val quietEnds: Boolean = true) : SpeechDetector {
    private var read = 0L
    private var start = 0L
    private var silence = 0
    private val samples = ArrayList<Float>()
    private val ready = ArrayDeque<DetectedSpeech>()
    var flushes = 0
        private set
    override val speaking get() = samples.size >= onsetSamples
    override fun accept(frame: FloatArray) {
        for (sample in frame) {
            if (sample != 0f) {
                if (samples.isEmpty()) start = read
                repeat(silence) { samples += 0f }
                samples += sample
                silence = 0
            } else if (samples.isNotEmpty() && ++silence == MIN_VOICE_SAMPLES) finishSegment()
            read++
        }
    }

    private fun finishSegment() {
        if (speaking) ready.add(DetectedSpeech(start, samples.toFloatArray()))
        samples.clear()
        silence = 0
    }

    override fun next() = ready.removeFirstOrNull()
    override fun reset() {
        read = 0
        silence = 0
        samples.clear()
        ready.clear()
    }

    override fun flush() { flushes++; finishSegment() }
    override fun endsQuietly(pcm: FloatArray) = quietEnds && pcm.takeLast(MIN_VOICE_SAMPLES).all { it == 0f }
}

class StreamingSpeechTest {
    @Test fun aStorageBoundaryInsideAVadFrameDoesNotPadOrSplitSpeech() {
        val detector = SampleSpeechDetector()
        val first = FloatArray(SAMPLE_RATE * AUDIO_CLIP_SECONDS)
        first.fill(1f, first.size - 4800)
        val second = FloatArray(SAMPLE_RATE)
        second.fill(2f, 0, 4800)
        val heard = mutableListOf<DetectedSpeech>()
        val collect = { speech: DetectedSpeech -> heard.add(speech.copy(samples = speech.samples.copyOf())); Unit }
        StreamingSpeech(detector).use { stream ->
            stream.accept(first, 0, first.size, collect)
            assertTrue(heard.isEmpty())
            assertEquals(0, detector.flushes)
            stream.accept(second, 0, second.size, collect)
            stream.finish(collect)
        }
        val whole = heard.single()
        assertEquals(first.size - 4800L, whole.start)
        assertArrayEquals(FloatArray(9600) { if (it < 4800) 1f else 2f }, whole.samples, 0f)
    }

    @Test fun hardLimitClosesContinuousVoiceWithoutReusingSamples() {
        val input = FloatArray(SAMPLE_RATE * 49) { (it + 1).toFloat() }
        val lengths = mutableListOf<Int>()
        var cursor = 0
        val collect = { speech: DetectedSpeech ->
            assertEquals(cursor.toLong(), speech.start)
            assertArrayEquals(input.copyOfRange(cursor, cursor + speech.samples.size), speech.samples, 0f)
            cursor += speech.samples.size
            lengths += speech.samples.size
            Unit
        }
        StreamingSpeech(SampleSpeechDetector()).use { stream ->
            stream.accept(input, 0, SAMPLE_RATE * AUDIO_CLIP_SECONDS, collect)
            stream.accept(input, SAMPLE_RATE * AUDIO_CLIP_SECONDS, input.size, collect)
            stream.finish(collect)
        }
        assertEquals(3, lengths.size)
        assertTrue(lengths.all { it <= MAX_OPEN_VOICE_SAMPLES + VAD_FRAME_SAMPLES })
        assertEquals(input.size, cursor)
    }

    @Test fun aShortContinuationAfterTheSafetySplitIsNotTreatedAsIsolatedSpeech() {
        val input = FloatArray(MAX_OPEN_VOICE_SAMPLES + 4800) { (it + 1).toFloat() }
        val parts = mutableListOf<DetectedSpeech>()
        val collect = { span: DetectedSpeech -> parts += span.copy(samples = span.samples.copyOf()) }
        StreamingSpeech(SampleSpeechDetector()).use { stream ->
            stream.accept(input, 0, input.size, collect)
            stream.finish(collect)
        }
        assertEquals(2, parts.size)
        assertEquals(parts.first().samples.size.toLong(), parts.last().start)
        assertTrue(parts.last().samples.size in 1 until MIN_VOICE_SAMPLES)
        assertArrayEquals(input, parts.first().samples + parts.last().samples, 0f)
    }

    @Test fun standaloneSpeechShorterThanHalfASecondIsStillDropped() {
        val input = FloatArray(4800) { 1f }
        StreamingSpeech(SampleSpeechDetector()).use { stream ->
            stream.accept(input, 0, input.size) { fail("Isolated short sound accepted") }
            stream.finish { fail("Isolated short sound accepted at flush") }
        }
    }
}
