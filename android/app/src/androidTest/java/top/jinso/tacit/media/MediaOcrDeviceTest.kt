package top.jinso.tacit.media

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.TacitApp
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import javax.crypto.spec.SecretKeySpec

@RunWith(AndroidJUnit4::class)
class MediaOcrDeviceTest {
    private val runner = InstrumentationRegistry.getInstrumentation()
    private val app = runner.targetContext.applicationContext as TacitApp

    private fun recognize(name: String, mime: String, bytes: ByteArray): MediaAnalysis {
        val dir = Files.createTempDirectory(app.cacheDir.toPath(), "synthetic-ocr").toFile()
        try {
            val key = SecretKeySpec(ByteArray(32) { it.toByte() }, "AES")
            val files = MediaLibrary(dir, { key }, {})
            val item = (files.save(MediaBatch("", "", false), 0, MediaSelection(name, mime), bytes.inputStream()) as SaveMedia.Saved).item
            val result = analyzeMedia(app, item, { files.open(item.id) }) {}
            assertTrue(files.finish(item, result))
            assertNull(result.failure)
            assertEquals(result.cues, MediaLibrary(dir, { key }, {}).load().single().cues)
            files.delete(item.id)
            assertFalse(File(dir, item.id + ".blob").exists())
            assertTrue(files.load().isEmpty())
            return result
        } finally { dir.deleteRecursively() }
    }

    @Test fun recognizesPrintedChineseAndLatinWithoutAPairedComputer() {
        val picture = Bitmap.createBitmap(1200, 360, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(picture)
        canvas.drawColor(Color.WHITE)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 92f; color = Color.BLACK }
        canvas.drawText("展厅入口", 64f, 135f, paint)
        canvas.drawText("AMBER HALL 218", 64f, 290f, paint)
        val out = ByteArrayOutputStream()
        assertTrue(picture.compress(Bitmap.CompressFormat.PNG, 100, out))
        picture.recycle()
        val cue = recognize("board.png", "image/png", out.toByteArray()).cues.single()
        val printed = cue.text.filterNot(Char::isWhitespace)
        assertEquals(CueKind.OCR, cue.kind)
        assertTrue(printed, "入口" in printed && "218" in printed)
    }

    @Test fun silentVideoCanBeSampledFromEncryptedBlocksWithoutASpeechModel() {
        val bytes = runner.context.assets.open("fixtures/media-silent.mp4").use { it.readBytes() }
        val result = recognize("movie.mp4", "video/mp4", bytes)
        assertEquals(4000L, result.durationMs)
        assertTrue(result.cues.isEmpty())
    }

    @Test fun matchesChineseOnTheClosestFrameUsingAndroidUnicodeRules() {
        val frame = MediaCue(CueKind.OCR, 0, "琥珀展台")
        val speech = MediaCue(CueKind.SPEECH, 18_000, "走到琥珀展台")
        assertEquals(listOf(SharedWords("琥珀展台", 1, 2, 17_000)),
            sharedWords(listOf(frame, frame.copy(atMs = 17_000), speech)))
    }
}
