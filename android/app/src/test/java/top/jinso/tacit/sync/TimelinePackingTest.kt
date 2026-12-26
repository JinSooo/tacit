package top.jinso.tacit.sync

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer

class TimelinePackingTest {
    @Test fun acceptsLegacyUtf8AndOnlyShrinksLargerPayloads() {
        val text = JSONObject().put("body", "蓝色风铃🔔的图纸\n".repeat(11000))
            .put("relisten", JSONObject().put("0", JSONObject.NULL))
        val original = text.toString().toByteArray()
        val data = TimelinePacking.encode(text)
        assertTrue(data.size < original.size / 5)
        assertArrayEquals(original, TimelinePacking.unpack(data))
        for (input in listOf(original, data)) assertEquals(text.toString(), TimelinePacking.decode(input).toString())
        val tiny = "{}".toByteArray()
        assertSame(tiny, TimelinePacking.pack(tiny))
        val random = java.util.Random(55)
        for (size in listOf(128, 1024, 98304)) {
            val noisy = ByteArray(size).also(random::nextBytes).also { it[0] = 123 }
            val stored = TimelinePacking.pack(noisy)
            assertTrue(stored.size <= size)
            assertArrayEquals(noisy, TimelinePacking.unpack(stored))
        }
    }

    @Test fun rejectsTruncatedCorruptedOrOverlongEncodingBeforePublishing() {
        val data = TimelinePacking.encode(JSONObject().put("body", "海面".repeat(7000)))
        val inputs = listOf(data.copyOf(3), data.copyOf(data.size - 1), data + 0.toByte(),
            data.clone().apply { this[lastIndex] = (last().toInt() xor 1).toByte() },
            data.clone().apply { ByteBuffer.wrap(this).putInt(1, Int.MAX_VALUE) },
            data.clone().apply { ByteBuffer.wrap(this).putInt(1, 128) })
        for (input in inputs) assertThrows(Exception::class.java) { TimelinePacking.decode(input) }
    }
}
