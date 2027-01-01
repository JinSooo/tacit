package top.jinso.tacit.media

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.Secrets
import java.io.File
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.SecretKey

internal sealed interface SaveMedia {
    data class Saved(val item: MediaItem, val duplicate: Boolean = false) : SaveMedia
    data object Deleted : SaveMedia
}

// PEM markers can be in a different field or frame from the encoded lines.
// Preserve the boundaries so each timestamp keeps its own sanitized text.
private val boundary = Regex("""-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----""")
private val encodedLine = Regex("""(?<!\S)[A-Za-z0-9+/=]{16,}(?!\S)""")
private fun sanitized(fields: List<String>): List<String> {
    val block = fields.any { boundary.containsMatchIn(it) }
    return fields.map { value ->
        val text = if (!block) value else encodedLine.replace(boundary.replace(value, "[已脱敏]"), "[已脱敏]")
        Secrets.redact(text).text
    }
}

private fun MediaAnalysis.cuesFor(attempt: MediaItem): List<MediaCue> {
    val text = sanitized(cues.map { it.text })
    val fresh = cues.mapIndexed { i, cue -> cue.copy(text = text[i]) }
    if (failure != null && fresh.isEmpty()) return attempt.cues
    if (attempt.kind != MediaKind.VIDEO) return fresh
    if (failure == null || attempt.cues.isEmpty()) return fresh.sortedBy { it.atMs }
    // A decoder can return just the first frames before failing. Keep an existing
    // track intact until a retry produces its replacement, without duplicating lines.
    return CueKind.entries.flatMap { kind ->
        val previous = attempt.cues.filter { it.kind == kind }
        val current = fresh.filter { it.kind == kind }
        if (previous.isNotEmpty() && (current.isEmpty() || kind in failedTracks)) previous else current
    }.sortedBy { it.atMs }
}

/** Owned by the application. No entries in the recording ledger, send queue, backups or model inputs. */
internal class MediaLibrary(
    private val dir: File,
    private val key: (existing: Boolean) -> SecretKey,
    private val syncDir: (File) -> Unit,
) {
    private val current = MutableStateFlow<List<MediaItem>?>(null)
    val items = current.asStateFlow()
    private val byDigest = mutableMapOf<String, String>()
    // Player and codec threads consult this on each read, including reads of a cached block.
    private val byId = ConcurrentHashMap<String, String>()
    private val cleanup = mutableSetOf<File>()
    private val cipher by lazy {
        MediaCipher(key(checkNotNull(dir.list()).any { it.endsWith(".entry") }))
    }
    private fun blob(id: String) = File(dir, "$id.blob")
    private fun entry(id: String) = File(dir, "$id.entry")

    @Synchronized fun load(): List<MediaItem> {
        current.value?.let { return it }
        check(dir.isDirectory || dir.mkdirs())
        val files = checkNotNull(dir.listFiles())
        val entries = files.filter { it.name.endsWith(".entry") }
        val drafts = mutableListOf<MediaItem>()
        byDigest.clear()
        byId.clear()
        for (file in entries) {
            val id = file.nameWithoutExtension
            require(mediaId.matches(id))
            val data = cipher.open("entry-v1/$id", file.readBytes())
            val row = try { JSONObject(data.decodeToString()) } finally { data.fill(0) }
            val digest = row.getString("digest")
            check(byDigest.put(digest, id) == null)
            if (row.has("item")) {
                val item = MediaItem.read(row.getJSONObject("item"))
                check(item.id == id)
                byId[id] = digest
                drafts += item
            }
        }
        // A blob without an entry was never committed, or was deleted before the unlink.
        // Never sweep anything until every entry (including every tombstone) authenticated.
        for (file in files) {
            if (!mediaId.matches(file.nameWithoutExtension)) continue
            if (file.extension == "part" || file.extension == "copy" ||
                (file.extension == "blob" && !byId.containsKey(file.nameWithoutExtension))) cleanup += file
        }
        current.value = drafts.sortedWith(mediaOrder)
        retryCleanup()
        return checkNotNull(current.value)
    }

    // A tombstone must reach storage before its blob is reclaimed. Failed unlinks are retried
    // on the next resume, without locking the rest of the library or retaining any plaintext.
    @Synchronized fun retryCleanup() {
        if (cleanup.isEmpty()) return
        syncDir(dir)
        val removed = cleanup.filter { !it.exists() || it.delete() }
        syncDir(dir)
        cleanup.removeAll(removed.toSet())
        check(cleanup.isEmpty())
    }

    fun save(
        batch: MediaBatch, order: Int, selection: MediaSelection, input: InputStream,
        checkActive: () -> Unit = {},
    ): SaveMedia {
        load()
        val id = Ids.next()
        val stage = File(dir, "$id.copy")
        try {
            val bytes = cipher.copyOriginal(id, selection, input, stage, checkActive)
            val (title, body) = sanitized(listOf(batch.title.trim(), batch.body.trim()))
            val safe = batch.copy(title = title, body = body)
            val name = safeMediaName(selection.name).ifEmpty {
                "media." + bytes.kind.extensions.entries.first { it.value == bytes.mime }.key
            }
            val item = MediaItem(id, safe, order, name, bytes.kind, bytes.mime, bytes.size)
            // The encrypted entry, including its deletion marker, belongs to a
            // single visibility domain. A public import never resolves to private data.
            val digest = (if (batch.private) "private:" else "normal:") + bytes.digest
            synchronized(this) {
                checkActive()
                val all = checkNotNull(current.value)
                val previous = byDigest[digest]
                if (previous != null) {
                    val saved = all.firstOrNull { it.id == previous } ?: return SaveMedia.Deleted
                    if (!saved.batch.attachments.containsAll(safe.attachments)) {
                        val linked = saved.copy(batch = saved.batch.copy(attachments = saved.batch.attachments + safe.attachments))
                        write(saved.id, digest, linked)
                        return SaveMedia.Saved(linked, duplicate = true)
                    }
                    return SaveMedia.Saved(saved, duplicate = true)
                }
                Files.move(stage.toPath(), blob(id).toPath(), ATOMIC_MOVE)
                try {
                    syncDir(dir)
                    write(id, digest, item)
                } finally {
                    if (!entry(id).exists()) blob(id).delete()
                }
                return SaveMedia.Saved(item)
            }
        } finally { stage.delete() }
    }

    @Synchronized fun open(id: String): MediaBytes {
        val item = checkNotNull(load().firstOrNull { it.id == id })
        return MediaBytes(blob(id), cipher, id, item.size) { byId.containsKey(id) }
    }

    @Synchronized fun retry(id: String): MediaItem? {
        val item = load().firstOrNull { it.id == id && it.state.retry } ?: return null
        val pending = item.copy(state = MediaState.PROCESSING, failure = null)
        write(id, byId.getValue(id), pending)
        return pending
    }

    /** Only the still-current attempt may publish. Deletion and a later retry both win over a late decoder. */
    @Synchronized fun finish(attempt: MediaItem, result: MediaAnalysis): Boolean {
        if (attempt.state != MediaState.PROCESSING || load().none { it === attempt }) return false
        val updated = attempt.copy(
            durationMs = result.durationMs ?: attempt.durationMs, failure = result.failure,
            state = if (result.failure == null) MediaState.READY else MediaState.FAILED,
            cues = result.cuesFor(attempt),
        )
        write(attempt.id, byId.getValue(attempt.id), updated)
        return true
    }

    @Synchronized fun delete(id: String) {
        load()
        byId[id]?.let { write(id, it, null) }
        retryCleanup()
    }

    private fun write(id: String, digest: String, item: MediaItem?) {
        val row = JSONObject().put("digest", digest).put("item", item?.json())
        val data = row.toString().toByteArray()
        val stage = File(dir, "$id.part")
        try {
            stage.outputStream().use {
                it.write(cipher.seal("entry-v1/$id", data))
                it.fd.sync()
            }
            Files.move(stage.toPath(), entry(id).toPath(), ATOMIC_MOVE)
            byDigest[digest] = id
            if (item == null) {
                byId.remove(id)
                cleanup += blob(id)
            } else byId[id] = digest
            val rest = checkNotNull(current.value).filterNot { it.id == id }
            current.value = if (item == null) rest else (rest + item).sortedWith(mediaOrder)
            if (item != null) syncDir(dir)
        } finally {
            data.fill(0)
            stage.delete()
        }
    }

    private companion object {
        val mediaId = Regex("[0-9A-HJKMNP-TV-Z]{26}")
        val mediaOrder = compareByDescending<MediaItem> { it.batch.savedAt }.thenBy { it.batch.groupId }.thenBy { it.order }
    }
}
