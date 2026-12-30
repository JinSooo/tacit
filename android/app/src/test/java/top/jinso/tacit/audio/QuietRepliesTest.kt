package top.jinso.tacit.audio

import java.io.File
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.round
import kotlin.math.sin
import kotlin.math.sqrt
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

// A changing fundamental and overtone balance. These fixtures exercise the
// signal gates; only the injected detector decides whether this is speech.
internal fun syntheticSyllable(length: Int = 6000) = FloatArray(length) { i ->
    val t = i.toDouble() / length
    val phase = 2 * PI * (155 + 50 * t) * i / SAMPLE_RATE
    (.002 * sin(PI * t) * (sin(phase) + (.2 + .9 * t) * sin(3 * phase) + .3 * sin(5 * phase))).toFloat()
}

class QuietRepliesTest {
    private val speech = mapOf(0 to .9f)
    private val hearAll: (FloatArray) -> List<IntRange> = { listOf(it.indices) }

    // Same correlated background as the iPhone room and impact controls.
    private fun room(size: Int, scale: Float = 1f): FloatArray {
        var seed = 32
        var last = 0
        return FloatArray(size) {
            seed = seed * 1_664_525 + 1_013_904_223
            last = (seed ushr 24) - 128 + last * 7 / 8
            round(last * scale) / 32768f
        }
    }

    private fun noInference(pcm: FloatArray, occupied: List<IntRange> = emptyList()) {
        val found = QuietReplies.find(pcm, occupied, { throw AssertionError("Unnecessary second VAD") },
            { throw AssertionError("Unnecessary classification") })
        assertTrue(found.isEmpty())
    }

    @Test fun silenceSteadyNoiseClicksAndAnAlarmNeverLoadTheExtraModels() {
        val size = AUDIO_CLIP_SECONDS * SAMPLE_RATE
        noInference(FloatArray(size))
        noInference(room(size))
        noInference(FloatArray(size) { if (it % 2 == 0) 1f / 32768 else -1f / 32768 })
        noInference(room(96000, .04f).apply { this[8191] = .9f; this[64000] = -.05f })
        noInference(room(96000, .025f).apply {
            for (i in 30000 until 44000) this[i] += (70 * sin(2 * PI * 400 * i / SAMPLE_RATE) / 32768).toFloat()
        })
        noInference(syntheticSyllable(2479))
    }

    @Test fun aMovingOrPulsingMotorWithFixedHarmonicsCannotImpersonateAReply() {
        for (pulsing in listOf(false, true)) {
            val pcm = FloatArray(3 * SAMPLE_RATE)
            for (i in 0 until 22000) {
                val phase = 2 * PI * (198 + if (pulsing) 0.0 else .01 * i) * i / SAMPLE_RATE
                val level = if (pulsing) sin(i * .001) else 1.0
                pcm[SAMPLE_RATE + i] = (.007 * level * (sin(phase) + .4 * sin(2 * phase) + .2 * sin(4 * phase))).toFloat()
            }
            noInference(pcm)
        }
        val motor = room(96000, .23f)
        for (i in 0 until 15500) {
            val phase = 2 * PI * 198 * i / SAMPLE_RATE
            motor[SAMPLE_RATE + i] += (.012 * (sin(phase) + .4 * sin(2 * phase) + .2 * sin(4 * phase))).toFloat()
        }
        noInference(motor)
    }

    @Test fun mainSpeechMusicAndContinuationsOwnTheirSamplesEvenOutOfOrder() {
        val pcm = FloatArray(7 * SAMPLE_RATE)
        for (at in listOf(1200, 24000, 56000, 88000, 104000)) syntheticSyllable().copyInto(pcm, at)
        val saved = pcm.copyOf()
        val occupied = listOf(104000..Int.MAX_VALUE, 86000..99999, 99990..104999, -1200..19999, 22000..34000)
        val ranges = QuietReplies.find(pcm, occupied, hearAll) { speech }
        val reply = ranges.single()
        assertTrue(56000 in reply && 61999 in reply)
        assertTrue(reply.first > 34000 && reply.last < 86000)
        assertArrayEquals(saved, pcm, 0f)
        noInference(pcm, occupied + listOf(34001..85999))
    }

    @Test fun twoDifferentLevelsOnOppositeSidesOfAnImpactNeverBorrowTheImpact() {
        val pcm = FloatArray(5 * SAMPLE_RATE)
        val click = 38217
        pcm[click] = .9f
        syntheticSyllable().copyInto(pcm, 18000)
        val softer = syntheticSyllable().map { it / 16 }.toFloatArray()
        softer.copyInto(pcm, 48000)
        val found = QuietReplies.find(pcm, emptyList(), { probe ->
            assertEquals(.375f, probe.maxOf { abs(it) }, .00001f)
            listOf(probe.indices)
        }) { speech }
        assertEquals(2, found.size)
        assertTrue(21000 in found.first() && 51000 in found.last())
        assertTrue(found.first().last < click && found.last().first > click)
        assertArrayEquals(softer, pcm.copyOfRange(48000, 48000 + softer.size), 0f)
    }

    @Test fun filteringDoesNotShiftTheSignalOrChangeTheMusicCheck() {
        val pcm = room(96000, .04f)
        syntheticSyllable().forEachIndexed { i, sample -> pcm[32000 + i] += sample }
        val saved = pcm.copyOf()
        val probes = mutableListOf<FloatArray>()
        val found = QuietReplies.find(pcm, emptyList(), { copy ->
            probes += copy.copyOf()
            if (probes.size == 1) emptyList() else listOf(copy.indices)
        }) {
            assertArrayEquals(probes.first(), it, 0f)
            speech
        }
        val window = found.single()
        assertTrue(35000 in window)
        val (raw, filtered) = probes
        assertEquals(raw.size, filtered.size)
        assertFalse(raw.contentEquals(filtered))
        // The independent probe must suppress noise while preserving phase.
        fun energy(a: FloatArray, b: FloatArray, n: Int = a.size) =
            (0 until n).sumOf { a[it].toDouble() * b[it] }
        assertTrue(energy(raw, filtered) > .8 * sqrt(energy(raw, raw) * energy(filtered, filtered)))
        assertTrue(energy(filtered, filtered, 4096) < energy(raw, raw, 4096))
        assertArrayEquals(saved, pcm, 0f)
    }

    @Test fun marginsStopAtBothInclusiveNeighbourEdgesEvenOffTheFrameGrid() {
        val pcm = FloatArray(50000) { .8f }
        val gap = 16613..24250
        pcm.fill(0f, gap.first, gap.last + 1)
        syntheticSyllable().copyInto(pcm, gap.first + 900)
        val blocked = listOf(0 until gap.first, (gap.last + 1)..pcm.lastIndex)
        val found = QuietReplies.find(pcm, blocked, { probe ->
            assertEquals(gap.count(), probe.size)
            assertEquals(.375f, probe.maxOf { abs(it) }, .00001f)
            listOf(probe.indices)
        }) { speech }
        assertEquals(listOf(gap), found)
    }

    @Test fun barelyQuantizedSyllableStillHasEvidenceBetweenFrameBoundaries() {
        val word = syntheticSyllable(3000).map { round(it * 750) / 32768 }.toFloatArray()
        for (shift in 0 until VAD_FRAME_SAMPLES step VAD_FRAME_SAMPLES / 4) {
            val start = SAMPLE_RATE / 2 + shift
            val pcm = FloatArray(2 * SAMPLE_RATE)
            word.copyInto(pcm, start)
            val range = QuietReplies.find(pcm, emptyList(), hearAll) { speech }.single()
            assertTrue("shift=$shift", start in range && start + word.lastIndex in range)
        }
    }

    @Test fun anOffsetRetryCannotReturnDetectorPaddingOrMoveTheOriginalClock() {
        val pcm = syntheticSyllable(6157)
        val saved = pcm.copyOf()
        val copies = mutableListOf<FloatArray>()
        val found = QuietReplies.find(pcm, emptyList(), { probe ->
            copies += probe
            if (copies.size == 1) listOf(0..511) else {
                assertEquals(copies.first().size + VAD_FRAME_SAMPLES / 2, probe.size)
                listOf(probe.indices)
            }
        }) { window ->
            assertEquals(pcm.size, window.size)
            copies += window
            speech
        }
        assertEquals(listOf(pcm.indices), found)
        assertEquals(3, copies.size)
        assertTrue(copies.all { it.all { sample -> sample == 0f } })
        assertArrayEquals(saved, pcm, 0f)
        val paddingOnly = QuietReplies.find(pcm, emptyList(), { listOf(0..1000, it.size - 700 until it.size) }) {
            throw AssertionError("Padding alone is not a reply")
        }
        assertTrue(paddingOnly.isEmpty())
    }

    @Test fun sharedMusicVetoAndMissingModelsCannotAddClips() {
        val pcm = syntheticSyllable()
        val fixtures = JSONArray(File("../../schema/fixtures/audio-music-policy.json").readText())
        for (i in 0 until fixtures.length()) {
            val row = fixtures.getJSONObject(i)
            val json = row.getJSONObject("probabilities")
            val labels = json.keys().asSequence().associateWith { json.getDouble(it).toFloat() }.mapKeys { it.key.toInt() }
            val found = QuietReplies.find(pcm, emptyList(), hearAll) { labels }
            assertEquals(row.getString("name"), labels.isEmpty() || row.getBoolean("music"), found.isEmpty())
        }
        assertTrue(QuietReplies.find(pcm, emptyList(), hearAll) { null }.isEmpty())
        assertTrue(QuietReplies.find(pcm, emptyList(), hearAll) { mapOf(0 to Float.NaN) }.isEmpty())
        assertThrows(IllegalStateException::class.java) {
            QuietReplies.find(pcm, emptyList(), hearAll) { error("Unavailable classifier") }
        }
        assertThrows(IllegalStateException::class.java) {
            QuietReplies.find(pcm, emptyList(), { throw UnsatisfiedLinkError() }) { speech }
        }
        assertTrue(QuietReplies.find(pcm, emptyList(), { emptyList() }) { speech }.isEmpty())
    }

    @Test fun repeatedEventsHaveOneBlockBudgetIncludingRetriesAndClassifierVetoes() {
        val pcm = FloatArray(AUDIO_CLIP_SECONDS * SAMPLE_RATE)
        for (i in 1 until AUDIO_CLIP_SECONDS) syntheticSyllable().copyInto(pcm, i * SAMPLE_RATE)
        for (miss in listOf(false, true)) {
            var samples = 0
            var tags = 0
            val replies = QuietReplies.find(pcm, emptyList(), {
                samples += ((it.size + 511) / 512) * 512
                if (miss) emptyList() else listOf(it.indices)
            }) { tags++; mapOf(137 to .9f) }
            assertTrue(samples in 1..8 * SAMPLE_RATE)
            assertEquals(if (miss) 0 else 4, tags)
            assertTrue(replies.isEmpty())
        }
    }
}
