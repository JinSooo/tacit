package top.jinso.tacit.media

import top.jinso.tacit.audio.SAMPLE_RATE
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Downmix and average in sample-time units. Keep the fractional frame between codec buffers. */
internal class MediaPcm(val rate: Int, val channels: Int, val floatingPoint: Boolean) {
    private var covered = 0
    private var sum = 0f
    private val frameBytes = channels * if (floatingPoint) 4 else 2

    init {
        require(rate in 1_000..384_000 && channels in 1..32)
    }

    fun convert(bytes: ByteBuffer): FloatArray {
        bytes.order(ByteOrder.nativeOrder())
        require(bytes.remaining() % frameBytes == 0)
        val length = (bytes.remaining() / frameBytes * SAMPLE_RATE.toLong() + covered) / rate
        val out = FloatArray(Math.toIntExact(length))
        var index = 0
        while (bytes.hasRemaining()) {
            var mono = 0f
            repeat(channels) {
                mono += if (floatingPoint) bytes.float.coerceIn(-1f, 1f) else bytes.short / 32768f
            }
            mono /= channels
            if (!mono.isFinite()) mono = 0f
            var time = SAMPLE_RATE
            while (time > 0) {
                val part = minOf(time, rate - covered)
                sum += mono * part
                covered += part
                time -= part
                if (covered == rate) {
                    out[index++] = sum / rate
                    sum = 0f
                    covered = 0
                }
            }
        }
        return out
    }
}
