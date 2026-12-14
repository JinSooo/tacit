package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.UUID
import javax.crypto.spec.SecretKeySpec

/** Review findings on the index queries and the segment cut's row swap (2026-12-14). */
class AudioIndexLookupTest {
    @get:Rule val temp = TemporaryFolder()

    /** A duplicated record ID used to resolve to the first row; relisten and segment recording must refuse it. */
    @Test fun aRecordIdOnTwoTranscriptsResolvesToNothing() {
        val store = jvmAudioStore(temp.newFolder(), { SecretKeySpec(ByteArray(32) { 9 }, "AES") })
        val clip = store.add(ShortArray(SAMPLE_RATE) { 1 }, 1_000L)
        fun row(text: String) = JSONObject().put("recordId", "record-1").put("clipId", clip).put("conversationId", "scene-1")
            .put("start", 1_000L).put("end", 2_000L).put("utterances", JSONArray().put(JSONObject().put("text", text)))
        store.addTranscript(row("first"))
        assertEquals("first", store.transcript("record-1")!!.getJSONArray("utterances").getJSONObject(0).getString("text"))
        store.addTranscript(row("second"))
        assertNull(store.transcript("record-1"))
    }

    private val root = "01JF" + "0".repeat(20) + "R1"
    private val fragment = "01JF" + "0".repeat(20) + "F1"

    /** One clip with two published lines; the cut removes the first. */
    private fun cut(db: JsonFileAudioIndex): SegmentDeletePlan {
        val id = UUID.randomUUID().toString()
        val count = SAMPLE_RATE * 2
        fun line(start: Int) = JSONObject().put("start", start).put("length", SAMPLE_RATE / 2).put("speaker", "voice-0")
        val clip = JSONObject().put("id", id).put("start", 1_000L).put("samples", count).put("analyzed", true)
            .put("conversation", "scene-1").put("utterances", JSONArray(listOf(0, SAMPLE_RATE).map {
                line(it).put("done", true).put("record", root)
            }))
        val text = JSONObject().put("recordId", root).put("clipId", id).put("conversationId", "scene-1")
            .put("start", 1_000L).put("end", 2_500L)
            .put("utterances", JSONArray(listOf(line(0).put("text", "fictional one"), line(SAMPLE_RATE).put("text", "fictional two"))))
        db.write(AudioIndexChange().apply { clip(ClipRow(clip)); transcript(TranscriptRow(text)) })
        return SegmentDeletePlan("hub", "op-1", "phone", "v1", 0, 1, 0L until SAMPLE_RATE / 2L,
            listOf(SegmentDeleteBlock(id, 0, count, "sealed")),
            listOf(SegmentRoot(root, id, listOf(SegmentFragment(fragment, "ref-1", listOf(1))))))
    }

    /** A blocked checkpoint after the swap must not let the cut count as cleaned, on the first try or a retry. */
    @Test fun theRowSwapIsNotDoneUntilTheLogIsEmptied() {
        val db = JsonFileAudioIndex(File(temp.newFolder(), AUDIO_INDEX_DB))
        val plan = cut(db)
        val rows = SegmentIndexRows(db)
        val entry = rows.entry(plan)
        db.checkpoints = false
        assertThrows(IllegalStateException::class.java) { rows.apply(plan, entry) }
        assertEquals(entry.replacement, rows.digest(plan))
        assertEquals(setOf(fragment), db.read().transcripts.map { it.recordId }.toSet())
        // The retry sees the rows already swapped and still checkpoints.
        assertThrows(IllegalStateException::class.java) { rows.apply(plan, entry) }
        db.checkpoints = true
        rows.apply(plan, entry)
    }
}
