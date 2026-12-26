package top.jinso.tacit.audio

import java.io.File
import java.io.RandomAccessFile
import java.nio.file.Files
import java.util.UUID
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PreciseModelFilesTest {
    @get:Rule val temp = TemporaryFolder()
    private val fast = TranscriptionSettings()

    private fun files(dir: File, compact: Boolean = false) {
        for (resource in LocalTranscription.resources) {
            val size = if (compact) resource.alternates.firstOrNull()?.first ?: resource.bytes else resource.bytes
            RandomAccessFile(dir.resolve(resource.path), "rw").use { it.setLength(size) }
        }
    }

    @Test fun releaseCountsTheInstalledVariantAndDoesNotTouchUnrelatedFiles() {
        for (compact in listOf(false, true)) {
            val dir = temp.newFolder()
            files(dir, compact)
            val other = dir.resolve("other").apply { writeText("fixture") }
            val models = PreciseModelFiles(dir)
            val shown = checkNotNull(models.preview(fast))
            assertTrue(LocalTranscription.ready(dir))
            assertEquals(if (compact) 1_569_375_462L else 1_880_540_390L, shown.bytes)
            val result = models.release(shown, fast)
            assertFalse(result.incomplete)
            assertEquals(shown.bytes, result.bytes)
            assertEquals(0L, models.release(shown, fast).bytes)
            assertNull(models.preview(fast))
            assertFalse(LocalTranscription.ready(dir))
            assertEquals("fixture", other.readText())
        }
    }

    @Test fun staleConfirmationCannotRemoveNewFilesOrThePreferredOfflineModel() {
        val dir = temp.newFolder()
        files(dir)
        val models = PreciseModelFiles(dir)
        val shown = checkNotNull(models.preview(fast))
        for (cloud in listOf(false, true)) {
            val keep = TranscriptionSettings(quality = "precise", cloud = cloud)
            assertNull(models.preview(keep))
            assertEquals(0, models.release(shown, keep).bytes)
        }
        files(dir, compact = true)
        assertEquals(0, models.release(shown, fast).bytes)
        assertTrue(LocalTranscription.ready(dir))
        PreciseSession.whileIdle {
            assertThrows(IllegalStateException::class.java) {
                PreciseSession.whileIdle { models.release(checkNotNull(models.preview(fast)), fast) }
            }
        }
        assertTrue(LocalTranscription.ready(dir))
    }

    @Test fun cleanupDoesNotFollowDirectoryOrWeightLinks() {
        val dir = temp.newFolder()
        val other = temp.newFile().apply { writeText("fixture") }
        Files.createSymbolicLink(dir.resolve("model.safetensors").toPath(), other.toPath())
        val link = Files.createSymbolicLink(temp.root.resolve("link").toPath(), dir.toPath())
        val files = PreciseModelFiles(dir)
        assertNull(files.preview(fast))
        dir.resolve("merges.txt").writeBytes(byteArrayOf(1, 2, 3))
        assertNull(PreciseModelFiles(link.toFile()).preview(fast))
        assertEquals(3, files.release(checkNotNull(files.preview(fast)), fast).bytes)
        assertEquals("fixture", other.readText())
    }

    @Test fun restartDropsOnlyTheInterruptedOneOffAndReleasesLeftoverCompactionFiles() {
        val work = temp.newFolder("transcription-download")
        val staged = work.resolve(UUID.randomUUID().toString()).also { check(it.mkdir()) }
        val other = work.resolve(UUID.randomUUID().toString()).also { check(it.mkdir()) }
        files(staged)
        files(other)
        staged.resolve(".single-recording").createNewFile()
        LocalTranscription.clearAbandonedDownloads(work)
        assertFalse(staged.exists())
        assertTrue(LocalTranscription.ready(other))
        val dir = temp.newFolder()
        val partial = TiedWeights.partial(dir.resolve("model.safetensors"))
        partial.writeBytes(byteArrayOf(1, 2, 3))
        val models = PreciseModelFiles(dir)
        assertEquals(3L, models.preview(fast)?.bytes)
        models.discardIncomplete()
        assertFalse(dir.exists())
        assertThrows(IllegalStateException::class.java) { PreciseModelFiles(other).discardIncomplete() }
        assertTrue(LocalTranscription.ready(other))
    }

    @Test fun temporaryDownloadIsRemovedOnSuccessFailureAndCancellationBeforeInference() {
        val work = temp.newFolder("transcription-download")
        val saved = temp.newFolder()
        files(saved)
        for (result in listOf("success", "cancel", "failed", "empty")) {
            val dir = work.resolve(UUID.randomUUID().toString()).also { check(it.mkdir()) }
            files(dir)
            val jobs = SpeechModelPreparation { it.run() }
            var reached = false
            jobs.preparePrecise(setOf("sample"), { _, _ ->
                if (result == "cancel") jobs.cancel()
                PreparedPreciseModel(dir)
            }, select = { error("Must not change default") }, refine = { _, model ->
                reached = true
                check(LocalTranscription.ready(checkNotNull(model.temporary)))
                if (result == "failed") error("Synthetic decoder failure")
                if (result == "empty") 0 else 1
            })
            assertEquals(result != "cancel", reached)
            assertEquals(when (result) {
                "cancel" -> SpeechPreparationPhase.CANCELLED
                "success" -> SpeechPreparationPhase.READY
                else -> SpeechPreparationPhase.ERROR
            }, jobs.state.value.phase)
            assertFalse(dir.exists())
            assertTrue(LocalTranscription.ready(saved))
        }
    }
}
