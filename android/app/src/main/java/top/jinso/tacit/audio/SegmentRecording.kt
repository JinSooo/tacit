package top.jinso.tacit.audio

import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.conversationSceneId
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault

// The phone's existing conversation ID is a UUIDv4. Preserve all 128 bits on the ULID wire.
internal fun segmentOrigin(scene: String): String {
    require(conversationSceneId.matches(scene))
    val bits = BigInteger(scene.replace("-", ""), 16)
    return (25 downTo 0).map { "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[bits.shiftRight(it * 5).toInt() and 31] }.joinToString("")
}

internal data class RecordedRoot(val record: HistoryRecord, val clip: String, val span: SegmentSpan, val lines: List<SegmentSpan>)
internal data class SegmentRecording(
    val origin: String, val start: Long, val blocks: List<SegmentDeleteBlock>, val anchors: List<SegmentAnchor>,
    val roots: List<RecordedRoot>,
    private val originals: Map<String, String> = emptyMap(),
) {
    val manifest: String = Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256")
        .digest(blocks.joinToString("|") { "${it.id}:${it.first}:${it.count}:${originals[it.id] ?: it.ciphertext}" }.toByteArray()))
    fun registration(root: RecordedRoot): JSONObject {
        fun SegmentSpan.pair() = JSONArray(listOf(start, until()))
        val points = anchors.filter { it.us in root.span.start..root.span.until() }
        check(points.first().us == root.span.start && points.last().us == root.span.until())
        val track = JSONObject().put("id", origin).put("anchors", JSONArray(points.map { JSONArray(listOf(it.us, it.frame)) }))
        return JSONObject().put("v", 1).put("capability", "audio_cut_v1").put("origin", origin)
            .put("root", root.record.id).put("generation", 0).put("manifest", manifest)
            .put("start", (start * 1000).toString()).put("span", root.span.pair())
            .put("lines", JSONArray(root.lines.mapIndexed { i, span -> JSONObject().put("line", i).put("span", span.pair()) }))
            .put("tracks", JSONArray().put(track))
    }
}

internal class SegmentRecordings(
    private val store: EncryptedAudioStore, private val vault: Vault, private val lock: Any,
    private val activeRun: () -> String?,
) {
    fun read(destination: SyncDestination, root: String): SegmentRecording = synchronized(lock) {
        val scene = checkNotNull(store.transcript(root)).getString("conversationId")
        recording(destination, scene)
    }

    fun pending(destination: SyncDestination): List<SegmentRecording> = synchronized(lock) {
        val registered = vault.registeredCuts(destination)
        val eligible = store.clips().filter { it.has("cutFirst") && !it.optBoolean("segmentSplit") }
            .mapTo(mutableSetOf()) { it.audioClipId() }
        store.transcripts().filter { it.optString("clipId") in eligible && it.getString("recordId") !in registered }
            .map { it.getString("conversationId") }.distinct().mapNotNull { scene ->
                try { recording(destination, scene) } catch (_: Exception) { null }
            }
    }

    // Reject gaps, changed versions, unattested legacy clips and unfinished ASR. Time proximity never joins runs.
    private fun recording(destination: SyncDestination, scene: String): SegmentRecording {
        val origin = segmentOrigin(scene)
        val clips = store.clipsOf(scene).sortedBy { it.getLong("start") }
        val first = clips.first()
        val start = first.getLong("start")
        val run = first.getString("captureRun")
        check(run.isNotBlank() && (run != activeRun() || System.currentTimeMillis() - clips.last().audioEnd() > 600_000))
        check(clips.zipWithNext().all { (a, b) ->
            continuousAudio(a, b) && b.getLong("cutFirst") == a.getLong("cutFirst") + a.getInt("samples")
        })
        val transcripts = store.transcriptsOf(scene)
        val files = store.segmentFiles()
        val frames = sortedSetOf(0L)
        fun time(frame: Long): Long {
            frames.add(frame)
            return frame * 1_000_000 / SAMPLE_RATE
        }
        val originals = mutableMapOf<String, String>()
        val blocks = clips.map { clip ->
            check(microphoneClip(clip) && clip.getBoolean("analyzed") && !clip.optBoolean("segmentSplit"))
            val id = clip.audioClipId()
            val from = clip.getLong("cutFirst") - first.getLong("cutFirst")
            check(time(from) == (clip.getLong("start") - start) * 1000)
            val (current, original) = store.cutDigests(files.original("$id.pcm.enc"))
            originals[id] = original
            val block = SegmentDeleteBlock(id, from, clip.getInt("samples"), current)
            frames.add(block.end)
            block
        }
        val roots = mutableListOf<RecordedRoot>()
        for ((i, clip) in clips.withIndex()) {
            val block = blocks[i]
            val rows = clip.getJSONArray("utterances").objects()
            check(rows.all { it.optBoolean("done") && !it.has("text") })
            if (rows.isEmpty()) continue
            val saved = transcripts.single { it.getString("clipId") == block.id }
            val id = saved.getString("recordId")
            check(vault.confirmedCutRoot(destination, id) && vault.hasLocalAudioTranscript(block.id, id))
            val record = checkNotNull(vault.get(id))
            check(record.start == clip.getLong("start") && record.sensitivity != "private")
            val text = record.body.split('\n')
            val savedRows = saved.getJSONArray("utterances").objects()
            check(savedRows.size == rows.size && text.size == rows.size)
            val span = SegmentSpan((record.start - start) * 1000, (checkNotNull(record.end) - start) * 1000)
            // The uploaded recording span uses millisecond precision. Do not extrapolate past its end.
            frames.add(span.until() * SAMPLE_RATE / 1_000_000)
            val lines = rows.mapIndexed { n, row ->
                val original = savedRows[n]
                check(row.getString("record") == id && original.getInt("start") == row.getInt("start") &&
                    original.getInt("length") == row.getInt("length") && original.audioContinuation() == row.audioContinuation() &&
                    original.getString("speaker") == row.getString("speaker") &&
                    publishedUtteranceText(original) == text[n].substringAfter('：', ""))
                if (row.has("nextAudio")) check(validContinuation(clip, row, clips[i + 1]))
                val from = block.first + row.getInt("start")
                val line = SegmentSpan(time(from), time(from + row.spokenSamples()))
                check(line.start >= span.start && line.until() <= span.until())
                line
            }
            check(lines.zipWithNext().all { (a, b) -> a.until() <= b.start })
            roots += RecordedRoot(record, block.id, span, lines)
        }
        check(roots.isNotEmpty() && roots.size == transcripts.size)
        // Keep every line boundary as an anchor. An odd 16 kHz frame falls between two integer microseconds.
        return SegmentRecording(origin, start, blocks, frames.map { SegmentAnchor(it * 1_000_000 / SAMPLE_RATE, it) }, roots, originals)
    }
}
