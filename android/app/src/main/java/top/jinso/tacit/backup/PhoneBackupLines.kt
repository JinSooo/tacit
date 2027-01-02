package top.jinso.tacit.backup

import java.time.OffsetDateTime
import java.util.concurrent.CancellationException
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.audio.AUDIO_CLIP_SECONDS
import top.jinso.tacit.audio.AudioContinuation
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.QUIET_PREFIX
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.audio.audioClipId
import top.jinso.tacit.audio.audioContinuation
import top.jinso.tacit.audio.audioPublication
import top.jinso.tacit.audio.isQuietReply
import top.jinso.tacit.audio.hasSpeechMask
import top.jinso.tacit.audio.microphoneClip
import top.jinso.tacit.audio.objects
import top.jinso.tacit.audio.publishedUtteranceText
import top.jinso.tacit.audio.retainedTranscriptAudio
import top.jinso.tacit.sources.Sources

private const val MAX_ROWS = 256
private const val MAX_SAMPLES = SAMPLE_RATE * AUDIO_CLIP_SECONDS
internal const val MAX_LINE_RECEIPT = 16 * 1024

/** A local index only. Nothing here changes the wire, remote objects or the contents of a document. */
internal class SealedPhoneLines(val root: String, val point: String, val data: ByteArray)
internal class PhoneLineCatalog(val digest: String, val points: List<String>)
internal class PhoneLineAccess(
    val record: JSONObject, val epoch: String, val catalog: String, val receipt: SealedPhoneLines,
    val fromArchive: Boolean = false,
) {
    val version = originalVersion(record) ?: throw CloudFailure(CloudIssue.CHANGED)
}

internal data class PhoneLineBlock(val clip: String, val position: Int, val start: Long, val count: Int, val id: String) {
    fun json() = JSONArray().put(clip).put(position).put(start).put(count).put(id)

    // The remote clock has millisecond precision. Reject a fractional boundary
    // instead of treating its rounded-down time as proof of sample continuity.
    fun continuesIn(next: PhoneLineBlock) = next.clip != clip && next.position != position &&
        count * 1000L % SAMPLE_RATE == 0L && next.start == start + count * 1000L / SAMPLE_RATE
}

internal data class PhoneLine(
    val catalog: String, val epoch: String, val point: PhonePoint, val version: String, val line: Int,
    val audio: TranscriptAudio, val first: PhoneLineBlock, val next: PhoneLineBlock?,
    val fromArchive: Boolean = false, val standaloneTag: String? = null,
) {
    val key get() = (if (fromArchive) "archive:" else "backup:") + audio.key
}

// The archive adds t_received. The immutable version that the phone still owns is the original ASR wire.
private fun originalVersion(record: JSONObject): String? {
    if (record.optInt("schema") != 1 || record.optString("kind") != "span" ||
        record.optString("source") != Sources.AUDIO || record.has("corrects") ||
        record.optJSONObject("capture")?.optString("method") != "asr" ||
        record.optString("sensitivity") != "normal" || record.optInt("redactions", -1) != 0 ||
        record.optString("source_ref").isBlank() || record.optString("body").isBlank() ||
        record.optString("body").hasSpeechMask()) return null
    val identity = JSONArray()
    for (key in listOf("device", "id", "source", "source_ref", "t_start", "t_end", "kind", "title", "body")) {
        identity.put(record.getString(key))
    }
    identity.put(record.optJSONObject("context")?.optJSONObject("extra")?.optString("conversation_scene_id").orEmpty())
    val bytes = identity.toString().toByteArray()
    return try { sha256(bytes).hexText() } finally { bytes.fill(0) }
}

/** Only committed, unambiguous ledger rows are eligible. Physical order and wall times never select a clip. */
internal class PhoneRecordingIndex(
    clips: List<JSONObject>, transcripts: List<JSONObject>, private val playable: (String, String) -> Boolean,
) {
    private val byClip = clips.groupBy { it.audioClipId() }.mapValues { it.value.singleOrNull() }
    private val byRoot = buildMap<String, JSONObject?> {
        for (saved in transcripts) {
            val root = saved.optString("recordId")
            if (byClip[saved.optString("clipId")] != null) put(root, saved)
        }
        // A duplicate in the ledger of an already expired clip is still ambiguous.
        val seen = hashSetOf<String>()
        for (saved in transcripts) {
            val root = saved.optString("recordId")
            if (containsKey(root) && !seen.add(root)) put(root, null)
        }
    }
    private val captured = mutableMapOf<String, PhonePublishedLines?>()

    fun publication(id: String) = captured[id]

    // Called for the exact post-redaction record admitted by the cloud archive writer, under the recorder lock.
    fun observe(record: JSONObject) {
        val root = record.optString("id")
        val saved = byRoot[root] ?: return
        val id = saved.getString("clipId")
        val clip = byClip[id] ?: return
        if (captured.containsKey(id)) {
            captured[id] = null
            return
        }
        // A bad or legacy ledger must not break the ordinary backup or create an approximate position.
        captured[id] = try {
            bind(record, clip, saved)
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: org.json.JSONException) { null }
        catch (_: java.time.DateTimeException) { null }
    }

    private fun bind(record: JSONObject, clip: JSONObject, saved: JSONObject): PhonePublishedLines? {
        val version = originalVersion(record) ?: return null
        val ref = record.getString("device") + ":" + Sources.AUDIO + ":audio:" + clip.audioClipId()
        if (sha256(ref.toByteArray()).hexText() != record.getString("source_ref") ||
            clip.optBoolean("segmentSplit") || clip.isQuietReply() || clip.optString("captureRun").isEmpty() ||
            saved.getJSONArray("utterances").length() !in 1..MAX_ROWS) return null
        val rows = saved.getJSONArray("utterances").objects()
        if (rows.any { it.has("nextAudio") && it.audioContinuation() == null }) return null
        val published = rows.indices.filter { publishedUtteranceText(rows[it]) != null }
        val lines = record.getString("body").split('\n')
        if (lines.size != published.size || lines.isEmpty()) return null
        val scene = record.optJSONObject("context")?.optJSONObject("extra")?.optString("conversation_scene_id")
        if (!scene.isNullOrEmpty() && scene != saved.getString("conversationId")) return null
        val start = OffsetDateTime.parse(record.getString("t_start"))
        // Recover labels from the archived wire. Names can have changed independently of the recorded speaker ID.
        // The timestamps are a consistency check only. Positions come from matching sample rows on both ledgers.
        var line = 0
        val original = audioPublication(clip, rows, start.offset) {
            lines[line++].substringAfter("] ", "").substringBefore('：')
        } ?: return null
        if (original.start != start.toInstant().toEpochMilli() ||
            original.end != OffsetDateTime.parse(record.getString("t_end")).toInstant().toEpochMilli() ||
            original.body != record.getString("body")) return null
        val retained = retainedTranscriptAudio(clip, saved, 0, 0, { byClip[it] != null }, playable, byClip::get)
        val prior = if (clip.has("previousAudio")) {
            clip.audioContinuation("previousAudio")?.samples?.takeIf { it in 1..clip.getInt("samples") } ?: return null
        } else 0
        val selected = published.mapIndexedNotNull { index, row ->
            val target = retained[row]?.audio ?: return@mapIndexedNotNull null
            if (target.startSample < prior || rows[row].optBoolean("relistenPrimaryOnly")) return@mapIndexedNotNull null
            target.continuation?.let { tail ->
                val next = byClip[tail.clipId] ?: return@mapIndexedNotNull null
                if (!microphoneClip(next) || next.optBoolean("pendingImport") || next.isQuietReply() ||
                    next.optBoolean("segmentSplit")) return@mapIndexedNotNull null
            }
            index to target
        }
        // Across a withdrawal we may only re-authorize a whole block that
        // belonged to this exact, still-public root. A neighbour's prefix, an
        // overlapping row or a clip with missing positions is insufficient.
        val standalone = !clip.has("previousAudio") && !clip.has(QUIET_PREFIX) &&
            rows.none { it.has("nextAudio") } && rows.size == selected.size
        return if (selected.isEmpty()) null else PhonePublishedLines(saved.getString("recordId"), version, selected, standalone)
    }
}

internal class PhonePublishedLines(
    val root: String, val version: String, val lines: List<Pair<Int, TranscriptAudio>>, val standalone: Boolean = false,
)
internal class PhoneClipSource(val id: String, val count: Int, val publication: () -> PhonePublishedLines?)

// The AAD makes moving a receipt between devices, deletion epochs, records or text revisions fail closed.
private fun lineName(epoch: String, version: String, fromArchive: Boolean) =
    (if (fromArchive) "tacit-phone/archive-lines/v1/" else "tacit-phone/local-lines/v1/") + "$epoch/$version"

internal fun stagePhoneLines(
    point: JSONObject, epoch: String, selected: List<PhoneClip>, manifest: JSONArray,
    seal: (String, ByteArray) -> ByteArray, stage: (List<SealedPhoneLines>) -> Unit, active: () -> Unit,
    fromArchive: Boolean = false,
) {
    val positions = mutableMapOf<String, Int>()
    selected.forEachIndexed { i, clip ->
        val id = clip.source?.id ?: return@forEachIndexed
        positions[id] = if (id in positions) -1 else i
    }
    fun block(id: String): PhoneLineBlock? {
        val i = positions[id]?.takeIf { it >= 0 } ?: return null
        val clip = selected[i]
        val source = clip.source ?: return null
        val stored = manifest.getJSONObject(i)
        if (source.count !in 1..MAX_SAMPLES || stored.getLong("start") != clip.start) return null
        return PhoneLineBlock(id, i, clip.start, source.count, stored.getString("id"))
    }
    val batch = ArrayList<SealedPhoneLines>()
    for (clip in selected) {
        active()
        val source = clip.source ?: continue
        val publication = source.publication() ?: continue
        val first = block(source.id) ?: continue
        val body = JSONObject().put("v", 1).put("point", point).put("first", first.json())
        if (fromArchive && publication.standalone) {
            body.put("standalone", manifest.getJSONObject(first.position).getString("tag"))
        }
        val rows = JSONArray()
        for ((line, target) in publication.lines) {
            if (target.clipId != first.clip || target.recordId != publication.root) continue
            val tail = target.continuation
            if (tail != null) {
                val next = block(tail.clipId) ?: continue
                if (!first.continuesIn(next) ||
                    tail.samples !in 1..next.count || target.endSample != first.count) continue
                body.put("next", next.json())
            }
            rows.put(JSONArray().put(line).put(target.utterance).put(target.startSample).put(target.endSample)
                .put(tail?.samples ?: 0))
        }
        if (rows.length() == 0) continue
        val bytes = body.put("lines", rows).toString().toByteArray()
        try {
            if (bytes.size > MAX_LINE_RECEIPT - 28) continue
            batch += SealedPhoneLines(publication.root, point.getString("id"),
                seal(lineName(epoch, publication.version, fromArchive), bytes))
        } finally { bytes.fill(0) }
        if (batch.size == 64) {
            stage(batch.toList())
            batch.clear()
        }
    }
    if (batch.isNotEmpty()) stage(batch)
}

internal fun PhoneLineAccess.openLines(unlock: (String, ByteArray) -> ByteArray): Map<Int, PhoneLine> {
    cloudCheck(receipt.root == record.getString("id") && receipt.data.size in 28..MAX_LINE_RECEIPT)
    val bytes = unlock(lineName(epoch, version, fromArchive), receipt.data)
    val data = try { JSONObject(String(bytes, Charsets.UTF_8)) } finally { bytes.fill(0) }
    val point = data.getJSONObject("point").point()
    cloudCheck(data.getInt("v") == 1 && point.scope.audio && point.id == receipt.point)
    fun block(key: String): PhoneLineBlock {
        val row = data.getJSONArray(key)
        val block = PhoneLineBlock(row.getString(0), row.getInt(1), row.getLong(2), row.getInt(3), row.getString(4))
        cloudCheck(block.clip.isNotEmpty() && block.position in 0 until point.clips && block.count in 1..MAX_SAMPLES)
        return block
    }
    val first = block("first")
    val standalone = (data.opt("standalone") as? String)?.takeIf { fromArchive && it.matches(Regex("[a-f0-9]{64}")) }
    val rows = data.getJSONArray("lines")
    val lineCount = record.getString("body").count { it == '\n' } + 1
    cloudCheck(rows.length() in 1..MAX_ROWS)
    return buildMap {
        repeat(rows.length()) { i ->
            val row = rows.getJSONArray(i)
            val line = row.getInt(0)
            val start = row.getInt(2)
            val end = row.getInt(3)
            val tail = row.getInt(4)
            cloudCheck(line in 0 until lineCount && line !in this && row.getInt(1) in 0 until MAX_ROWS &&
                start in 0 until first.count && end in (start + 1)..first.count)
            val next = if (tail == 0) null else block("next").also {
                cloudCheck(first.continuesIn(it) && end == first.count && tail in 1..it.count)
            }
            val audio = TranscriptAudio(receipt.root, first.clip, row.getInt(1), start, end,
                next?.let { AudioContinuation(it.clip, tail) })
            put(line, PhoneLine(catalog, epoch, point, version, line, audio, first, next, fromArchive, standalone))
        }
    }
}
