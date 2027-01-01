package top.jinso.tacit.media

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import java.util.UUID

internal const val MEDIA_SOURCE = "manual.media"

internal enum class MediaKind(val extensions: Map<String, String>) {
    IMAGE(mapOf("jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png",
        "webp" to "image/webp", "heic" to "image/heic", "heif" to "image/heif")),
    AUDIO(mapOf("wav" to "audio/wav", "m4a" to "audio/mp4", "mp3" to "audio/mpeg",
        "aac" to "audio/aac", "flac" to "audio/flac", "ogg" to "audio/ogg", "opus" to "audio/opus")),
    VIDEO(mapOf("mp4" to "video/mp4", "mov" to "video/quicktime", "m4v" to "video/x-m4v", "webm" to "video/webm"));

    companion object {
        fun forName(name: String) = entries.firstOrNull { name.substringAfterLast('.', "").lowercase() in it.extensions }
        fun forMime(type: String?) = when (type?.substringBefore('/')?.lowercase()) {
            "image" -> IMAGE
            "audio" -> AUDIO
            "video" -> VIDEO
            else -> null
        }
    }
}

internal enum class MediaState(val saved: Boolean, val retry: Boolean = false) {
    SAVING(false), PROCESSING(true), READY(true), FAILED(true, true), REJECTED(false),
}

internal enum class MediaFailure { MODEL, MEMORY, DECODE }
internal enum class CueKind { SPEECH, OCR }

internal data class MediaCue(
    val kind: CueKind, val atMs: Long, val text: String, val endMs: Long? = null,
    // One ordered list per displayed OCR line. Older imports only have the first observation (atMs).
    val lineTimesMs: List<List<Long>> = emptyList(),
) {
    init {
        require(atMs >= 0 && (endMs == null || endMs >= atMs))
    }

    fun json() = JSONObject().put("kind", kind.name.lowercase()).put("at_ms", atMs)
        .put("end_ms", endMs).put("text", text)
        .put("line_times_ms", lineTimesMs.takeIf { it.isNotEmpty() }?.let { JSONArray(it) })

    companion object {
        fun read(value: JSONObject) = MediaCue(
            CueKind.valueOf(value.getString("kind").uppercase()), value.getLong("at_ms"),
            value.getString("text"), if (value.has("end_ms")) value.getLong("end_ms") else null,
            value.optJSONArray("line_times_ms")?.let { lines ->
                List(lines.length()) { i ->
                    val times = lines.getJSONArray(i)
                    List(times.length()) { times.getLong(it) }
                }
            }.orEmpty(),
        )
    }
}

internal data class MediaBatch(
    val title: String, val body: String, val private: Boolean,
    val groupId: String = UUID.randomUUID().toString(), val savedAt: Long = System.currentTimeMillis(),
    val attachments: Set<String> = emptySet(),
)

internal data class MediaSelection(val name: String, val type: String?, val size: Long? = null) {
    val kind get() = MediaKind.forName(name) ?: MediaKind.forMime(type)
}

internal data class MediaItem(
    val id: String, val batch: MediaBatch, val order: Int, val fileName: String,
    val kind: MediaKind, val mime: String, val size: Long,
    val state: MediaState = MediaState.PROCESSING, val failure: MediaFailure? = null,
    val durationMs: Long? = null, val cues: List<MediaCue> = emptyList(),
) {
    init {
        require(size > 0 && state.saved && (state == MediaState.FAILED) == (failure != null))
    }

    val heading get() = batch.title.ifEmpty { fileName }

    fun json(): JSONObject = JSONObject().put("source", MEDIA_SOURCE).put("id", id)
        .put("group_id", batch.groupId).put("saved_at", batch.savedAt).put("order", order)
        .put("attachments", JSONArray(batch.attachments.toList()))
        .put("sensitivity", if (batch.private) "private" else "normal")
        .put("title", batch.title).put("body", batch.body).put("file_name", fileName)
        .put("kind", kind.name.lowercase()).put("mime", mime).put("size", size)
        .put("state", state.name.lowercase()).put("failure", failure?.name)
        .put("duration_ms", durationMs).put("cues", JSONArray().also { rows -> cues.forEach { rows.put(it.json()) } })

    companion object {
        fun read(row: JSONObject): MediaItem {
            require(row.getString("source") == MEDIA_SOURCE)
            val links = row.optJSONArray("attachments") ?: JSONArray()
            val batch = MediaBatch(row.getString("title"), row.getString("body"),
                row.getString("sensitivity") != "normal", row.getString("group_id"), row.getLong("saved_at"),
                (0 until links.length()).mapTo(linkedSetOf()) { links.getString(it) })
            val cues = row.getJSONArray("cues")
            return MediaItem(row.getString("id"), batch, row.getInt("order"), row.getString("file_name"),
                MediaKind.valueOf(row.getString("kind").uppercase()), row.getString("mime"), row.getLong("size"),
                MediaState.valueOf(row.getString("state").uppercase()),
                if (row.has("failure")) MediaFailure.valueOf(row.getString("failure")) else null,
                if (row.has("duration_ms")) row.getLong("duration_ms") else null,
                List(cues.length()) { MediaCue.read(cues.getJSONObject(it)) })
        }
    }
}

internal data class MediaAnalysis(
    val durationMs: Long? = null, val cues: List<MediaCue> = emptyList(), val failure: MediaFailure? = null,
    val failedTracks: Set<CueKind> = emptySet(),
)

internal class UnsupportedMedia : java.io.IOException()
internal class MediaSpaceRequired : java.io.IOException()

internal fun safeMediaName(raw: String): String = Secrets.redact(raw.substringAfterLast('/').substringAfterLast('\\')
    .filterNot { it.isISOControl() || it in '\u202A'..'\u202E' || it in '\u2066'..'\u2069' }.trim()).text.take(512)

/** The provider's name and type are hints. Check the bytes before accepting even a generically typed share. */
internal fun mediaType(input: MediaSelection, header: ByteArray, length: Int): Pair<MediaKind, String> {
    if (length < 12) throw UnsupportedMedia()
    fun tag(value: String, at: Int = 0) = value.indices.all { (header[at + it].toInt() and 255) == value[it].code }
    val second = header[1].toInt() and 255
    val mime = when {
        tag("\u00ff\u00d8\u00ff") -> "image/jpeg"
        tag("\u0089PNG\r\n\u001a\n") -> "image/png"
        tag("RIFF") && tag("WEBP", 8) -> "image/webp"
        tag("RIFF") && tag("WAVE", 8) -> "audio/wav"
        tag("fLaC") -> "audio/flac"
        tag("OggS") -> if (input.name.endsWith(".opus", true) || input.type == "audio/opus") "audio/opus" else "audio/ogg"
        tag("ID3") -> if (input.name.endsWith(".aac", true)) "audio/aac" else "audio/mpeg"
        tag("\u00ff") && second and 0xf6 == 0xf0 -> "audio/aac"
        tag("\u00ff") && second and 0xe0 == 0xe0 -> "audio/mpeg"
        tag("\u001a\u0045\u00df\u00a3") -> "video/webm"
        tag("ftyp", 4) -> when (String(header, 8, 4, Charsets.US_ASCII)) {
            "heic", "heix", "hevc", "hevx" -> "image/heic"
            "mif1", "msf1" -> "image/heif"
            "M4A ", "M4B " -> "audio/mp4"
            "qt  " -> "video/quicktime"
            "M4V " -> "video/x-m4v"
            "avif", "avis" -> throw UnsupportedMedia()
            else -> if (input.kind == MediaKind.AUDIO) "audio/mp4" else "video/mp4"
        }
        else -> throw UnsupportedMedia()
    }
    return checkNotNull(MediaKind.forMime(mime)) to mime
}
