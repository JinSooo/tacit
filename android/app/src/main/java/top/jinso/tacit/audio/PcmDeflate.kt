package top.jinso.tacit.audio

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.DataFormatException
import java.util.zip.Deflater
import java.util.zip.Inflater

/** Local clips only. UInt32 LE byte count + raw DEFLATE of the low and high bytes
 * of successive 16-bit differences. Arithmetic wraps, including at -32768/32767. */
internal object PcmDeflate {
    private const val MAX_BYTES = SAMPLE_RATE * 31 * 2

    fun pack(pcm: ByteArray): ByteArray? {
        if (pcm.size !in 4096..MAX_BYTES || pcm.size % 2 != 0) return null
        val count = pcm.size / 2
        val lanes = ByteArray(pcm.size)
        val out = ByteArray(pcm.size)
        val stream = Deflater(Deflater.BEST_SPEED, true)
        try {
            var previous = 0
            for (i in 0 until count) {
                val sample = (pcm[i * 2].toInt() and 255) or (pcm[i * 2 + 1].toInt() shl 8)
                val delta = sample - previous
                lanes[i] = delta.toByte()
                lanes[count + i] = (delta shr 8).toByte()
                previous = sample
            }
            ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN).putInt(pcm.size)
            stream.setInput(lanes)
            stream.finish()
            var offset = 4
            while (!stream.finished()) {
                val written = stream.deflate(out, offset, out.size - offset)
                offset += written
                if (written == 0 || offset == out.size) return null
            }
            return out.copyOf(offset)
        } finally {
            stream.end()
            lanes.fill(0)
            out.fill(0)
        }
    }

    /** Only decode authenticated payloads. Bound the output even for a damaged size field. */
    fun unpack(packed: ByteArray): ByteArray {
        if (packed.size !in 5 until MAX_BYTES) throw CorruptAudioFile()
        val size = ByteBuffer.wrap(packed).order(ByteOrder.LITTLE_ENDIAN).int
        if (size !in 4096..MAX_BYTES || size % 2 != 0 || size <= packed.size) throw CorruptAudioFile()
        val lanes = ByteArray(size + 1)
        val stream = Inflater(true)
        try {
            stream.setInput(packed, 4, packed.size - 4)
            var offset = 0
            while (!stream.finished()) {
                val n = stream.inflate(lanes, offset, lanes.size - offset)
                offset += n
                if (n == 0 || offset > size) throw CorruptAudioFile()
            }
            if (offset != size || stream.remaining != 0) throw CorruptAudioFile()
            val pcm = ByteArray(size)
            var sample = 0
            for (i in 0 until size / 2) {
                sample += (lanes[i].toInt() and 255) or (lanes[size / 2 + i].toInt() shl 8)
                pcm[i * 2] = sample.toByte()
                pcm[i * 2 + 1] = (sample shr 8).toByte()
            }
            return pcm
        } catch (error: DataFormatException) {
            throw CorruptAudioFile(error)
        } finally {
            stream.end()
            lanes.fill(0)
        }
    }
}
