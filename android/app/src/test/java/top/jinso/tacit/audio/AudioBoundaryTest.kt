package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class AudioBoundaryTest {
    private val at = 1_800_000_000_000L
    private val block = SAMPLE_RATE * AUDIO_CLIP_SECONDS
    private val disk = UntranscribedConversationTest.FakeAudioStore()
    private val voice = floatArrayOf(1f, 0f)
    private var run: String? = "fictional-session"
    private var elapsed = 100_000L
    private val decoded = mutableListOf<FloatArray>()
    private val published = mutableListOf<AudioPublication>()
    private val detectors = mutableListOf<SampleSpeechDetector>()

    init {
        val anchorId = disk.addClip(at - 30_000, FloatArray(block))
        val anchor = disk.clips().single { it.audioClipId() == anchorId }
        anchor.put("analyzed", true).put("utterances", JSONArray().put(JSONObject().put("start", 0)
            .put("length", SAMPLE_RATE * 21).put("speaker", "fictional-speaker").put("done", true)))
        val me = JSONObject().put("id", "fictional-speaker").putVector("vector", voice)
            .put("me", true).put("seconds", 21).put("segments", 1).put("conversations", JSONArray())
        disk.index.getJSONArray("speakers").put(me)
        disk.commit(listOf(anchor), listOf(me))
    }

    private fun capture(start: Long, pcm: FloatArray, session: String = "fictional-session",
        captured: Long? = null): JSONObject {
        val id = disk.addClip(start, pcm)
        return disk.clips().single { it.audioClipId() == id }.put("captureRun", session).also {
            if (captured != null) it.put("captureElapsed", captured)
            disk.saveClip(it)
        }
    }

    private fun process(store: AudioStore = disk, publish: (AudioPublication) -> String? = {
        published += it
        "record:${it.clipId}"
    }): DeferredAudioAnalysis? {
        val engine = object : SpeechEngine {
            override fun segments(pcm: FloatArray): List<VoiceSegment> = error("Expected streaming analysis")
            override fun detector() = SampleSpeechDetector().also { detectors += it }
            override fun embedding(samples: FloatArray) = voice
            override fun transcribe(samples: FloatArray): String {
                decoded += samples.copyOf()
                return samples.asSequence().filter { it != 0f }.distinct().joinToString(" ") {
                    when (it) {
                        1f -> "amber"
                        2f -> "notebook"
                        3f -> "violet"
                        else -> error("Unknown synthetic speech")
                    }
                }
            }
        }
        return AudioProcessor(store, Any(), engine).drain({ true },
            waitForNext = { audioTailDeadline(it, run, elapsed) }, publish = publish)
    }

    private fun first(length: Int = 4800) =
        capture(at, FloatArray(block).apply { fill(1f, block - length) }, captured = elapsed)
    private fun next(length: Int = 4800, size: Int = block, offset: Long = 30_000, session: String = "fictional-session",
        keepRecording: Boolean = true) =
        capture(at + offset, FloatArray(size).apply { fill(2f, 0, length) }, session,
            captured = elapsed.takeIf { keepRecording })

    @Test fun crossBoundarySentenceHasOneDecodeTheOriginalStartAndTwoPlayableRanges() {
        val first = first()
        val next = next()
        process()
        val output = published.single()
        val clock = Instant.ofEpochMilli(at + 29_700).atZone(ZoneId.systemDefault())
            .format(DateTimeFormatter.ofPattern("HH:mm:ss"))
        assertEquals(first.audioClipId(), output.clipId)
        assertEquals(at + 30_300L, output.end)
        assertEquals("[$clock] 我：amber notebook", output.body)
        val expected = FloatArray(9600) { if (it < 4800) 1f else 2f }
        assertArrayEquals(expected, decoded.single(), 0f)
        val record = "record:${output.clipId}"
        fun playable() = AudioLedger(disk).renderDetails(mapOf(record to output.body), now = at + 60_000,
            hasPlayableRecord = { id, row -> id == output.clipId && row == record }).getValue(record)
        val target = playable().audio.getValue(0).audio
        assertEquals(TranscriptAudio(record, output.clipId, 0, block - 4800, block,
            AudioContinuation(next.audioClipId(), 4800)), target)
        assertArrayEquals(expected, disk.joinAudio(disk.pcm(target.clipId), target.startSample,
            target.endSample, target.continuation), 0f)
        disk.dropPcm(next.audioClipId())
        assertTrue(playable().audio.isEmpty())
        assertEquals("我：amber notebook", playable().body)
    }

    @Test fun aFinalThreeTenthsFileCanFinishAnOtherwiseDiscardedShortPhrase() {
        first()
        next(size = 4800, keepRecording = false)
        run = null
        process()
        assertEquals(9600, decoded.single().size)
        assertEquals(1, published.size)
    }

    @Test fun silenceAtTheBoundaryStillProducesTwoIndependentUtterances() {
        capture(at, FloatArray(block).apply { fill(1f, 27 * SAMPLE_RATE, 29 * SAMPLE_RATE) })
        capture(at + 30_000, FloatArray(block).apply { fill(2f, SAMPLE_RATE, SAMPLE_RATE * 2) })
        process()
        assertEquals(listOf(2 * SAMPLE_RATE, SAMPLE_RATE), decoded.map { it.size })
        assertEquals(2, published.size)
        assertNull(disk.transcripts().first().getJSONArray("utterances").getJSONObject(0).audioContinuation())
    }

    @Test fun aTimeGapOrDifferentCaptureRunNeverJoinsTwoShortSounds() {
        first()
        next(offset = 30_001)
        capture(at + 60_001, FloatArray(block).apply { fill(1f, block - 4800) })
        capture(at + 90_001, FloatArray(block).apply { fill(2f, 0, 4800) }, "different-session")
        process()
        assertEquals(3, detectors.size)
        assertTrue(decoded.isEmpty())
        assertTrue(published.isEmpty())
    }

    @Test fun continuousSpeechIsDecodedInBoundedSlicesWithNoOverlapAcrossFiles() {
        capture(at, FloatArray(block) { 1f })
        capture(at + 30_000, FloatArray(block) { 2f })
        process()
        assertEquals(3, decoded.size)
        assertTrue(decoded.all { it.size <= MAX_OPEN_VOICE_SAMPLES + VAD_FRAME_SAMPLES })
        assertArrayEquals(FloatArray(block * 2) { if (it < block) 1f else 2f },
            decoded.flatMap { it.asIterable() }.toFloatArray(), 0f)
        assertEquals(2, published.size)
    }

    @Test fun aLiveTailWaitsThenJoinsWhenItsSuccessorArrives() {
        val first = first()
        assertEquals(DeferredAudioAnalysis(first.audioClipId(), 131_000), process())
        assertFalse(first.getBoolean("analyzed"))
        assertTrue(decoded.isEmpty())
        assertEquals(0, detectors.sumOf { it.flushes })
        elapsed += 30_000
        next()
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.single().body.endsWith("amber notebook"))
    }

    @Test fun timeoutOrStopFlushesEvenWithoutAnotherFile() {
        val first = first(length = SAMPLE_RATE)
        assertNotNull(process())
        elapsed = 131_000
        assertNull(process())
        assertEquals(SAMPLE_RATE, decoded.single().size)
        assertEquals(first.audioClipId(), published.single().clipId)

        val last = capture(at + 60_000, FloatArray(block).apply { fill(3f, block - SAMPLE_RATE) }, captured = elapsed)
        assertNotNull(process())
        run = null
        assertNull(process())
        assertEquals(last.audioClipId(), published.last().clipId)
        assertTrue(published.last().body.endsWith("violet"))
    }

    @Test fun removingTheOwnerBeforeAnalyzingItsSuccessorDoesNotResurrectItsTail() {
        val first = first()
        elapsed += 30_000
        val next = next(length = SAMPLE_RATE)
        assertEquals(next.audioClipId(), process()?.clipId)
        assertEquals(1, decoded.size)
        disk.discard(first.audioClipId())
        disk.reload()
        run = null
        process()
        assertEquals(1, decoded.size)
        assertEquals(1, published.size)
        assertFalse(disk.exists(next.audioClipId()))
    }

    @Test fun restartAfterStagingTheSuccessorPrefixReplaysTheUncommittedPairExactlyOnce() {
        val first = first()
        val next = next()
        val interrupted = object : AudioStore by disk {
            override fun commit(clips: Collection<JSONObject>, speakers: Collection<JSONObject>) {
                if (clips.any { it.audioClipId() == first.audioClipId() }) throw IOException("fixture interruption")
                disk.commit(clips, speakers)
            }
        }
        assertThrows(IOException::class.java) { process(interrupted) }
        disk.reload()
        assertEquals(AudioContinuation(first.audioClipId(), 4800),
            disk.clips().single { it.audioClipId() == next.audioClipId() }.audioContinuation("previousAudio"))
        assertFalse(disk.clips().single { it.audioClipId() == first.audioClipId() }.getBoolean("analyzed"))
        assertTrue(decoded.isEmpty())
        process()
        disk.reload()
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.single().body.endsWith("amber notebook"))
    }

    @Test fun restartAfterWaitingAndAfterPublicationDoesNotDecodeTheSameAudioTwice() {
        first()
        assertNotNull(process())
        disk.reload()
        elapsed += 30_000
        next()
        process()
        disk.reload()
        run = null
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.single().body.endsWith("amber notebook"))
    }

    @Test fun preparedTextCannotPublishIfItsSecondFileWasRemovedDuringRestart() {
        first()
        val next = next()
        assertThrows(IOException::class.java) { process { throw IOException("fixture publication interrupted") } }
        disk.dropPcm(next.audioClipId())
        disk.reload()
        run = null
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.isEmpty())
    }
}
