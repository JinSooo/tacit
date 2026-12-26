package top.jinso.tacit.audio

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import kotlin.random.Random
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PcmDeflateTest {
    @Test fun bothPhonesDecodeTheSameSignedExtremesIncludingWraparound() {
        val fixture = JSONObject(File("../../schema/fixtures/pcm-deflate.json").readText())
        val values = fixture.getJSONArray("samples")
        val pcm = ByteBuffer.allocate(2 * values.length() * fixture.getInt("repeat")).order(ByteOrder.LITTLE_ENDIAN)
        while (pcm.hasRemaining()) pcm.putShort(values.getInt((pcm.position() / 2) % values.length()).toShort())
        assertArrayEquals(pcm.array(), PcmDeflate.unpack(Base64.getDecoder().decode(fixture.getString("deflateV1"))))
        val packed = checkNotNull(PcmDeflate.pack(pcm.array()))
        assertArrayEquals(pcm.array(), PcmDeflate.unpack(packed))
        assertThrows(CorruptAudioFile::class.java) { PcmDeflate.unpack(packed.copyOf(packed.size - 2)) }
        assertThrows(CorruptAudioFile::class.java) { PcmDeflate.unpack(packed.copyOf().apply { this[3] = 127 }) }
        assertThrows(CorruptAudioFile::class.java) { PcmDeflate.unpack(packed.copyOf().apply { this[1]-- }) }
    }

    @Test fun boundedEvenWhenThereIsLittleToCompress() {
        val random = Random(42)
        assertNull(PcmDeflate.pack(ByteArray(4000)))
        assertNull(PcmDeflate.pack(random.nextBytes(SAMPLE_RATE * 60)))
        for (amplitude in listOf(0, 8, 2048)) {
            val pcm = ByteBuffer.allocate(SAMPLE_RATE * 60).order(ByteOrder.LITTLE_ENDIAN)
            while (pcm.hasRemaining()) pcm.putShort(random.nextInt(-amplitude, amplitude + 1).toShort())
            val packed = checkNotNull(PcmDeflate.pack(pcm.array()))
            if (amplitude == 0) assertTrue(packed.size < pcm.capacity() / 100)
            assertArrayEquals(pcm.array(), PcmDeflate.unpack(packed))
        }
    }
}
