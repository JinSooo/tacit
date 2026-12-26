package top.jinso.tacit.audio

import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

class PackedSpeechModelsDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext

    @Test fun interruptedRestoreIsReclaimedEvenWhenOnlyTheArchiveRemains() {
        assumeTrue(Build.VERSION.SDK_INT >= 30)
        val dir = File(context.cacheDir, UUID.randomUUID().toString()).apply { mkdirs() }
        try {
            val archive = dir.resolve("offline-weights.zip").apply { writeText("untouched") }
            val stage = dir.resolve(SpeechModels.required.first() + ".new").apply {
                parentFile!!.mkdirs()
                writeText("partial")
            }
            val userFile = dir.resolve("custom.onnx.new").apply { writeText("keep") }
            PackedSpeechModels.compact(context, dir) { true }
            assertFalse(stage.exists())
            // Startup cleanup runs even when a .new file was left in legacy mode on battery.
            val legacy = dir.resolve("raw-pcm-mode").apply { createNewFile() }
            stage.writeText("retry")
            PackedSpeechModels.clearPartial(dir)
            assertTrue(legacy.isFile)
            assertFalse(stage.exists())
            assertEquals("untouched", archive.readText())
            assertEquals("keep", userFile.readText())
        } finally { dir.deleteRecursively() }
    }

    @Test fun unknownModelsAreNeverReplaced() {
        val dir = File(context.cacheDir, UUID.randomUUID().toString()).apply { mkdirs() }
        try {
            SpeechModels.required.forEach { name ->
                File(dir, name).apply { parentFile!!.mkdirs(); writeText("custom") }
            }
            assertEquals(0L, PackedSpeechModels.compact(context, dir) { true })
            assertFalse(PackedSpeechModels.packed(dir))
            assertTrue(SpeechModels.required.all { File(dir, it).readText() == "custom" })
        } finally { dir.deleteRecursively() }
    }

    /** The opt-in fixture contains the four catalog files and 16 kHz public speech, never app data. */
    @Test fun sameTranscriptEmbeddingAndOriginalFilesAfterColdLoadAndRollback() {
        val fixture = File(context.filesDir, "model-roundtrip")
        assumeTrue(Build.VERSION.SDK_INT >= 30 && File(fixture, "sample.pcm").isFile)
        val dir = File(context.cacheDir, UUID.randomUUID().toString()).apply { mkdirs() }
        try {
            SpeechModels.required.forEach { File(fixture, it).copyTo(File(dir, it)) }
            val buffer = ByteBuffer.wrap(File(fixture, "sample.pcm").readBytes()).order(ByteOrder.LITTLE_ENDIAN)
            val pcm = FloatArray(buffer.remaining() / 2) { buffer.short / 32768f }
            fun checkModels(): Pair<String, FloatArray> = LocalSpeechEngine(context, dir).use { engine ->
                val vector = checkNotNull(engine.voiceprint(pcm))
                engine.finishAnalysis()
                val text = engine.transcribe(pcm)
                check(text.isNotBlank() && vector.isNotEmpty())
                text to vector
            }
            val start = SystemClock.elapsedRealtime()
            val raw = checkModels()
            val rawTime = SystemClock.elapsedRealtime() - start
            var checks = 0
            assertThrows(IllegalStateException::class.java) {
                PackedSpeechModels.compact(context, dir) { ++checks < 6 }
            }
            assertTrue(dir.walk().none { it.name.endsWith(".new") })
            assertTrue(SpeechModels.required.all { File(dir, it).isFile })
            val before = dir.walk().filter(File::isFile).sumOf { it.length() }
            val saved = PackedSpeechModels.compact(context, dir) { true }
            assertTrue(saved > 50_000_000)
            assertEquals(before - saved, dir.walk().filter(File::isFile).sumOf { it.length() })
            assertTrue(PackedSpeechModels.ready(dir))
            assertFalse(File(dir, SpeechModels.required.first()).exists())
            assertEquals(0L, PackedSpeechModels.compact(context, dir) { true })
            val loaded = SystemClock.elapsedRealtime()
            repeat(2) {
                val packed = checkModels()
                assertEquals(raw.first, packed.first)
                assertArrayEquals(raw.second, packed.second, 0f)
            }
            val packedTime = (SystemClock.elapsedRealtime() - loaded) / 2
            instrumentation.sendStatus(1, Bundle().apply {
                putString("packProbe", "saved=$saved rawMs=$rawTime packedMs=$packedTime")
            })
            val speaker = SpeechModels.required.last()
            val partial = File(dir, speaker)
            partial.writeText("changed by another import")
            assertThrows(IllegalStateException::class.java) { PackedSpeechModels.compact(context, dir) { true } }
            assertEquals("changed by another import", partial.readText())
            assertTrue(PackedSpeechModels.packed(dir))
            File(fixture, speaker).copyTo(partial, overwrite = true)
            // An OEM asset failure must recover without a download, including after a partial restore.
            val recovered = PackedSpeechModels.load(context, dir, SpeechModels.required.first()) { assets, path ->
                if (assets != null) throw java.io.IOException("asset loader unavailable")
                File(path).isFile
            }
            assertTrue(recovered)
            PackedSpeechModels.restore(dir)
            assertFalse(PackedSpeechModels.packed(dir))
            SpeechModels.required.forEach { name ->
                assertEquals(-1L, mismatch(File(dir, name), File(fixture, name)))
            }
        } finally { dir.deleteRecursively() }
    }

    private fun mismatch(a: File, b: File): Long {
        if (a.length() != b.length()) return 0L
        val left = ByteArray(65536)
        val right = ByteArray(left.size)
        a.inputStream().use { x -> b.inputStream().use { y ->
            var at = 0L
            while (true) {
                val count = x.read(left)
                if (count == -1) return -1L
                if (count != y.read(right) || !left.contentEquals(right)) return at
                at += count
            }
        } }
    }
}
