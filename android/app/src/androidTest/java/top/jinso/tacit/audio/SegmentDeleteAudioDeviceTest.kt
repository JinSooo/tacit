package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID

/** H owns replay, conflict and quota. S owns delivery. Mac decodes a different physical format. */
@RunWith(AndroidJUnit4::class)
class SegmentDeleteAudioDeviceTest {
    private val fixture = InstrumentationRegistry.getInstrumentation().context.assets
        .open("fixtures/segment-delete.json").bufferedReader().use { JSONObject(it.readText()) }
    private val audio = fixture.getJSONObject("audio")
    private val android = audio.getJSONObject("android")
    private val cut = audio.getJSONArray("cutFrames").let { it.getLong(0) until it.getLong(1) }

    private fun isolated(run: (Context) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "cut-${UUID.randomUUID()}"
        val dir = File(base.noBackupFilesDir, name)
        val keys = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(keys::add), mode)
        }
        try { run(context) } finally {
            dir.deleteRecursively()
            keys.forEach(base::deleteSharedPreferences)
        }
    }

    private fun signal(frame: Int) = (1 + frame % 20000).toShort()
    private fun block(store: EncryptedAudioStore, span: IntRange): SegmentDeleteBlock {
        val id = store.add(ShortArray(span.count()) { signal(span.first + it) }, 100000L + span.first * 1000L / SAMPLE_RATE)
        val hash = store.segmentFiles().original("$id.pcm.enc").cutDigest()
        return SegmentDeleteBlock(id, span.first.toLong(), span.count(), hash)
    }

    @Test fun A02_overlapAndThreeBlocks() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val files = store.segmentFiles()
        assertTrue(files.stage.mkdir())
        var zero = 0
        var same = 0
        fun verify(span: IntRange) {
            val b = block(store, span)
            files.stagePcm(b, listOf(cut, 40000L until 45000L))
            assertEquals(b.ciphertext, files.original(b.name).cutDigest())
            EncryptedAudioStore(context).segmentFiles().read(File(files.stage, b.name)) { bytes ->
                val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
                assertEquals(span.count() * 2, bytes.size)
                for (frame in span) {
                    val expected = if (frame.toLong() in cut) { zero++; 0.toShort() } else { same++; signal(frame) }
                    assertEquals(expected, buffer.short)
                }
            }
        }
        android.getJSONArray("blocks").objects().forEach { item ->
            val span = item.getJSONArray("global")
            verify(span.getInt(0) until span.getInt(1))
        }
        assertEquals(android.getInt("zeroStored"), zero)
        assertEquals(android.getInt("sameStored"), same)
        verify(0 until 41000)
        verify(40000 until 51000)
        verify(51000 until 96000)
    }

    @Test fun A02_badIndexOnlyAllowsProvenPrefix() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val first = block(store, 0 until 46000)
        val second = block(store, 46000 until 96000)
        val fixture = android.getJSONObject("nextBlockWithMissingIndex")
        val count = fixture.getJSONArray("knownPrefix").getInt(1)
        val owner = store.clips().first()
        owner.getJSONArray("utterances").put(JSONObject().put("start", 38400).put("length", 7600)
            .put("speaker", "fixture").put("nextAudio", AudioContinuation(second.id, count).json()))
        store.saveClip(owner)
        store.itemFile(second.id, META).writeBytes(byteArrayOf(1))
        val files = EncryptedAudioStore(context).segmentFiles()
        assertTrue(files.stage.mkdir())
        files.stageKnownPrefix(first, 0, second)
        files.read(File(files.stage, second.name)) {
            val buffer = ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN)
            repeat(second.count) { i ->
                assertEquals(if (i < fixture.getInt("keepFrom")) 0.toShort() else signal(46000 + i), buffer.short)
            }
        }
        assertEquals(second.ciphertext, files.original(second.name).cutDigest())
    }

    @Test fun A02_filenameAuthenticationAndVersion() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val files = store.segmentFiles()
        val b = block(store, 0 until 50000)
        val other = block(store, 0 until 50000)
        assertTrue(files.stage.mkdir())
        val original = files.original(b.name)
        val bytes = original.readBytes()
        files.original(other.name).copyTo(original, overwrite = true)
        assertThrows(IllegalStateException::class.java) { files.stagePcm(b, listOf(cut)) }
        assertThrows(CorruptAudioFile::class.java) { files.stagePcm(b.copy(ciphertext = original.cutDigest()), listOf(cut)) }
        bytes[bytes.lastIndex] = (bytes.last() + 1).toByte()
        original.writeBytes(bytes)
        assertThrows(CorruptAudioFile::class.java) { files.stagePcm(b.copy(ciphertext = original.cutDigest()), listOf(cut)) }
        assertTrue(files.stage.listFiles()!!.isEmpty())
    }
}
