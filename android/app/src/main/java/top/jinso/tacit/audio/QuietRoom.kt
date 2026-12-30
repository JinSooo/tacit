package top.jinso.tacit.audio

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/** Spectral evidence belongs to the candidate, never to its playback padding. */
internal class QuietRoom private constructor(private val centers: List<Int>, private val noise: FloatArray?) {
    fun supports(voice: IntRange): Boolean = centers.count { it in voice } >= 4

    fun filtered(pcm: FloatArray, window: IntRange): FloatArray? = noise?.let { filter(pcm, window, it) }

    companion object {
        private const val SIZE = VAD_FRAME_SAMPLES
        private const val HOP = SIZE / 2
        private val taper = FloatArray(SIZE) { sin(PI * (it + .5) / SIZE).toFloat() }
        private val cosine = FloatArray(HOP) { cos(2 * PI * it / SIZE).toFloat() }
        private val sine = FloatArray(HOP) { sin(2 * PI * it / SIZE).toFloat() }
        private val reversed = IntArray(SIZE) { Integer.reverse(it) ushr (32 - Integer.numberOfTrailingZeros(SIZE)) }

        fun analyze(pcm: FloatArray, window: IntRange, active: IntRange, floor: Float, high: Float): QuietRoom? {
            var first = window.first
            var last = window.last
            while (first <= last && pcm[first] == 0f) first++
            while (last >= first && pcm[last] == 0f) last--
            // Measure movement on the whole unpadded word. The high-energy group
            // alone can omit a weak initial consonant.
            if (floor == 0f && (first..last - SIZE + 1 step SIZE).none { 2 * power(pcm, it) < high }) return null
            val interior = (maxOf(first, active.first) + HOP)..(minOf(last, active.last) - HOP + 1)
            val frame = Spectrum()
            val noise = FloatArray(HOP + 1)
            var references = 0
            // Measure only the quiet margins of this word. A nearby impact, silence
            // or another syllable is not a noise reference. Do not invent a floor.
            if (floor > 0f) {
                for (start in window.first..window.last - SIZE + 1 step HOP) {
                    if (start <= active.last && start + SIZE > active.first) continue
                    val energy = power(pcm, start)
                    if (energy < floor / 4 || energy > floor * 3) continue
                    frame.read(pcm, window, start + HOP)
                    for (k in noise.indices) noise[k] += frame.power[k]
                    references++
                }
            }
            val stable = references >= 8
            if (stable) for (k in noise.indices) noise[k] /= references.toFloat()
            else noise.fill(0f)

            val centers = mutableListOf<Int>()
            var least = 1f
            var most = 0f
            for (center in active.first..active.last step HOP) {
                frame.read(pcm, window, center)
                if (hasStructure(frame.power, noise)) centers += center - window.first
                // Digital padding and a nearly silent edge can give a steady tone
                // an entirely different spectrum. Only compare full, audible frames.
                if (center !in interior) continue
                if (power(pcm, center - HOP) * 16 <= high) continue
                val share = dominantShare(frame.power)
                least = minOf(least, share)
                most = maxOf(most, share)
            }
            if (centers.size < 4 || most - least < .1f) return null
            return QuietRoom(centers, if (stable) noise else null)
        }

        private fun power(pcm: FloatArray, start: Int): Float {
            var sum = 0f
            for (i in start until start + SIZE) sum += pcm[i] * pcm[i]
            return sum
        }

        // A motor can change both pitch and loudness without changing its timbre.
        // Follow the dominant frequency across bins and measure its share of the
        // voice band, so movement across a bin boundary cannot mimic a syllable.
        private fun dominantShare(power: FloatArray): Float {
            var sum = 0f
            var strongest = 3
            for (k in 3..105) {
                sum += power[k]
                if (power[k] > power[strongest]) strongest = k
            }
            var band = 0f
            for (k in maxOf(3, strongest - 2)..minOf(105, strongest + 2)) band += power[k]
            return if (sum > 0f) band / sum else 0f
        }

        // As in iPhone QuietRoom, look for two distinct peaks from 94 Hz to
        // 3.3 kHz. A single alarm frequency or a broad hiss is not evidence.
        private fun hasStructure(power: FloatArray, noise: FloatArray): Boolean {
            var sum = 0f
            var peak = 0f
            var strongest = 0
            for (k in 3..105) {
                val ratio = power[k] / (noise[k] + 1e-12f)
                sum += ratio
                if (ratio > peak) { peak = ratio; strongest = k }
            }
            if (peak <= maxOf(24f, .1f * sum)) return false
            val second = maxOf(15f, .02f * sum)
            return (3..105).any { abs(it - strongest) >= 3 && power[it] > second * (noise[it] + 1e-12f) }
        }

        // Half-sine analysis and synthesis with 50% overlap. Apply a soft mask
        // based on three consecutive spectra and discard the copy after VAD.
        private fun filter(pcm: FloatArray, window: IntRange, noise: FloatArray): FloatArray {
            val output = FloatArray(window.last - window.first + 1)
            var frame = Spectrum()
            var next = Spectrum()
            val previous = FloatArray(HOP + 1)
            frame.read(pcm, window, window.first)
            frame.power.copyInto(previous)
            for (center in 0 until output.size + HOP step HOP) {
                next.read(pcm, window, window.first + center + HOP)
                for (i in 0 until SIZE) {
                    val k = minOf(i, SIZE - i)
                    val smooth = previous[k] + 2 * frame.power[k] + next.power[k]
                    val gain = maxOf(.055f, 1f - 10 * noise[k] / (smooth + 1e-12f))
                    frame.real[i] *= gain
                    frame.imaginary[i] *= gain
                }
                frame.transform(inverse = true)
                for (j in maxOf(0, center - HOP) until minOf(output.size, center + HOP)) {
                    val i = j - center + HOP
                    output[j] += frame.real[i] * taper[i] / SIZE
                }
                frame.power.copyInto(previous)
                val scratch = frame
                frame = next
                next = scratch
            }
            return output
        }
    }

    // Fixed-size radix-2 transform. Reuse two workspaces, with no per-frame
    // allocations or extra native dependency on the phone.
    private class Spectrum {
        val real = FloatArray(SIZE)
        val imaginary = FloatArray(SIZE)
        val power = FloatArray(HOP + 1)

        fun read(pcm: FloatArray, window: IntRange, center: Int) {
            for (i in 0 until SIZE) {
                val index = center - HOP + i
                real[i] = if (index in window) pcm[index] * taper[i] else 0f
            }
            imaginary.fill(0f)
            transform(inverse = false)
            for (i in power.indices) power[i] = real[i] * real[i] + imaginary[i] * imaginary[i]
        }

        fun transform(inverse: Boolean) {
            for (i in 0 until SIZE) {
                val j = reversed[i]
                if (i >= j) continue
                val re = real[i]
                val im = imaginary[i]
                real[i] = real[j]
                imaginary[i] = imaginary[j]
                real[j] = re
                imaginary[j] = im
            }
            var half = 1
            while (half < SIZE) {
                val step = SIZE / (2 * half)
                for (start in 0 until SIZE step 2 * half) {
                    for (offset in 0 until half) {
                        val a = start + offset
                        val b = a + half
                        val k = offset * step
                        val c = cosine[k]
                        val s = if (inverse) sine[k] else -sine[k]
                        val re = real[b] * c - imaginary[b] * s
                        val im = real[b] * s + imaginary[b] * c
                        real[b] = real[a] - re
                        imaginary[b] = imaginary[a] - im
                        real[a] += re
                        imaginary[a] += im
                    }
                }
                half *= 2
            }
        }
    }
}
