package top.jinso.tacit.sync

import java.nio.ByteBuffer
import java.util.zip.Deflater
import java.util.zip.Inflater
import org.json.JSONObject

/** Private to the encrypted cache. Legacy rows and incompressible objects are UTF-8 JSON.
 * A leading zero cannot start JSON. Check the exact size, checksum and end of the stream. */
internal object TimelinePacking {
    private const val HEADER = 5
    private const val MAX = 64 * 1024 * 1024

    fun encode(value: JSONObject) = pack(value.toString().toByteArray())

    fun pack(raw: ByteArray): ByteArray {
        if (raw.size !in 128..MAX) return raw
        val deflater = Deflater(Deflater.BEST_SPEED)
        try {
            deflater.setInput(raw)
            deflater.finish()
            val output = ByteArray(raw.size)
            val n = deflater.deflate(output, HEADER, raw.size - HEADER)
            if (!deflater.finished() || n + HEADER >= raw.size) return raw
            ByteBuffer.wrap(output).putInt(1, raw.size)
            return output.copyOf(HEADER + n)
        } finally { deflater.end() }
    }

    fun unpack(bytes: ByteArray): ByteArray {
        if (bytes.first() != 0.toByte()) return bytes
        val length = ByteBuffer.wrap(bytes).getInt(1)
        require(length in (bytes.size + 1)..MAX)
        val inflater = Inflater()
        try {
            inflater.setInput(bytes, HEADER, bytes.size - HEADER)
            val raw = ByteArray(length)
            check(inflater.inflate(raw) == length && inflater.finished() && inflater.remaining == 0)
            return raw
        } finally { inflater.end() }
    }

    fun decode(data: ByteArray) = JSONObject(unpack(data).decodeToString(throwOnInvalidSequence = true))
}
