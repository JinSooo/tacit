package top.jinso.tacit.audio

import java.io.File
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CancellationException
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TiedWeightsTest {
    @get:Rule val directory = TemporaryFolder()
    private val fixture = JSONObject(File("../../schema/fixtures/tied-weights.json").readText())
    private val bytes = Base64.getDecoder().decode(fixture.getString("source"))
    private val compact = fixture.getJSONObject("compact")
    private val model = SpeechModelResource("model", "", fixture.getLong("bytes"), fixture.getString("sha256"),
        alternates = listOf(compact.getLong("bytes") to compact.getString("sha256")))

    @Test fun interruptedStagingExpiresOnlyAfterAllItsFilesAreIdle() {
        val old = System.currentTimeMillis() - 7_200_000
        val active = directory.newFolder(java.util.UUID.randomUUID().toString())
        val other = directory.newFolder("saved-model")
        val abandoned = directory.newFolder(java.util.UUID.randomUUID().toString())
        File(active, "weights").writeBytes(bytes)
        File(abandoned, "weights").apply { writeBytes(bytes); check(setLastModified(old)) }
        listOf(active, other, abandoned).forEach { check(it.setLastModified(old)) }
        LocalTranscription.clearAbandonedDownloads(directory.root.canonicalFile)
        assertFalse(abandoned.exists())
        assertTrue(File(active, "weights").isFile)
        assertTrue(other.exists())
    }

    @Test fun decoderGetsExactlyTheSameFileAsOnDesktop() {
        val file = directory.newFile("model").apply { writeBytes(bytes) }
        assertTrue(TiedWeights.compact(file, model, ModelDownloadCancellation()))
        assertTrue(model.accepts(file.length(), MessageDigest.getInstance("SHA-256").digest(file.readBytes())
            .joinToString("") { "%02x".format(it) }))
        assertEquals(compact.getLong("bytes"), file.length())
        assertFalse(TiedWeights.compact(file, model, ModelDownloadCancellation()))
        assertEquals(1, directory.root.list()!!.size)
    }

    @Test fun downgradeRebuildsTheOriginalHeaderOffsetsAndEveryWeightByte() {
        val file = directory.newFile("model").apply { writeBytes(bytes) }
        assertTrue(TiedWeights.compact(file, model, ModelDownloadCancellation()))
        val packed = file.readBytes()
        assertFalse(TiedWeights.restore(file, model.copy(sha256 = "wrong")))
        assertFalse(TiedWeights.restore(file, model.copy(alternates = listOf(file.length() to "wrong"))))
        assertArrayEquals(packed, file.readBytes())
        val torn = packed.copyOf().apply { this[lastIndex]++ }
        file.writeBytes(torn)
        assertFalse(TiedWeights.restore(file, model))
        assertArrayEquals(torn, file.readBytes())
        file.writeBytes(packed)
        TiedWeights.partial(file).writeBytes(torn)
        assertTrue(TiedWeights.restore(file, model))
        assertArrayEquals(bytes, file.readBytes())
        assertFalse(TiedWeights.partial(file).exists())
        assertFalse(TiedWeights.restore(file, model))
    }

    @Test fun neverReplaceUnverifiedOrCancelledDownloads() {
        val file = directory.newFile("model").apply { writeBytes(bytes) }
        assertThrows(CancellationException::class.java) {
            TiedWeights.compact(file, model, ModelDownloadCancellation().also { it.cancel() })
        }
        assertFalse(TiedWeights.compact(file, model.copy(sha256 = "bad"), ModelDownloadCancellation()))
        assertFalse(TiedWeights.compact(file, model.copy(alternates = listOf(compact.getLong("bytes") to "bad")),
            ModelDownloadCancellation()))
        assertArrayEquals(bytes, file.readBytes())
        assertEquals(1, directory.root.list()!!.size)
    }
}
