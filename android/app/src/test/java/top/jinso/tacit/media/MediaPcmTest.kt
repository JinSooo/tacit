package top.jinso.tacit.media

import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class MediaPcmTest {
    @Test fun sampleTimeDoesNotDriftAt44100EvenWithUnevenDecoderBuffers() {
        val converter = MediaPcm(44100, 2, false)
        val frames = ByteBuffer.allocate(44_100 * 4).order(ByteOrder.nativeOrder())
        repeat(44_100) { frames.putShort(16384).putShort(8192) }
        frames.flip()
        var total = 0
        while (frames.hasRemaining()) {
            val chunk = frames.slice().apply { limit(minOf(frames.remaining(), 211 * 4)) }
            val pcm = converter.convert(chunk)
            total += pcm.size
            frames.position(frames.position() + chunk.limit())
            assertTrue(pcm.all { it == .375f })
        }
        assertEquals(16_000, total)
    }

    @Test fun upsampleFloatMonoAndRejectPartialInterleavedFrames() {
        val floats = ByteBuffer.allocate(12).order(ByteOrder.nativeOrder()).apply {
            putFloat(-.25f).putFloat(.5f).putFloat(Float.NaN).flip()
        }
        assertArrayEquals(floatArrayOf(-.25f, -.25f, .5f, .5f, 0f, 0f),
            MediaPcm(8000, 1, true).convert(floats), 0f)
        assertThrows(IllegalArgumentException::class.java) {
            MediaPcm(48_000, 2, false).convert(ByteBuffer.allocate(3))
        }
    }

    @Test fun legacyArchiveRoutingAndMixedSelection() {
        val zip = ImportRow(null, MediaSelection("Chat History_20260918.zip", "application/octet-stream"))
        val audio = ImportRow(null, MediaSelection("lecture.m4a", "application/octet-stream"))
        assertFalse(routesToMedia("application/zip", listOf(zip)))
        assertFalse(routesToMedia("application/x-zip-compressed", listOf(zip)))
        assertFalse(routesToMedia("application/octet-stream", listOf(zip)))
        assertFalse(routesToMedia("application/octet-stream", listOf(audio.copy(problem = CopyProblem.UNSUPPORTED))))
        assertFalse(routesToMedia("application/octet-stream", emptyList()))
        assertTrue(routesToMedia("application/octet-stream", listOf(audio)))
        assertTrue(routesToMedia("*/*", listOf(zip, audio)))
        for (mime in listOf("image/png", "audio/*", "video/mp4")) assertTrue(routesToMedia(mime, emptyList()))
    }
}
