package top.jinso.tacit.media

import android.app.Application
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.IntentCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import java.io.IOException
import java.time.LocalDateTime
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit

internal object PickLocalMedia : ActivityResultContracts.OpenMultipleDocuments() {
    override fun createIntent(context: Context, input: Array<String>): Intent =
        super.createIntent(context, input).addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_LOCAL_ONLY, true)
}

internal fun Intent.mediaStreams(): List<Uri?> = try {
    // Some Android releases only type-check the collection, not each parcel inside it.
    val attachments: List<*> = when (action) {
        Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(this, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE ->
            IntentCompat.getParcelableArrayListExtra(this, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        else -> emptyList<Uri>()
    }
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) emptyList()
    else if (attachments.isNotEmpty()) attachments.map { it as? Uri }
    else clipData?.let { clip ->
        List(if (action == Intent.ACTION_SEND) minOf(1, clip.itemCount) else clip.itemCount) { clip.getItemAt(it).uri }
    }.orEmpty()
} catch (_: RuntimeException) { emptyList() }

private fun Context.accepts(uri: Uri?): Boolean {
    if (uri?.scheme != ContentResolver.SCHEME_CONTENT) return false
    val authority = uri.authority?.substringAfterLast('@')?.takeIf(String::isNotBlank) ?: return false
    return authority != "$packageName.fileprovider" && authority != "$packageName.calltrial" &&
        packageManager.resolveContentProvider(authority, 0)?.packageName != packageName
}

internal enum class CopyProblem { UNSUPPORTED, UNREADABLE, NO_SPACE, DELETED }
internal data class ImportRow(
    val uri: Uri?, val selection: MediaSelection,
    val problem: CopyProblem? = null, val savedId: String? = null, val duplicate: Boolean = false,
)

internal fun Context.inspectMedia(uri: Uri?, type: String?): ImportRow {
    val unknown = MediaSelection("", type)
    if (uri == null || !runCatching { accepts(uri) }.getOrDefault(false)) {
        return ImportRow(null, unknown, CopyProblem.UNSUPPORTED)
    }
    val resolver = contentResolver
    val reported = runCatching { resolver.getType(uri) }.getOrNull()
    val mime = reported?.takeIf { MediaKind.forMime(it) != null } ?: type
    val selection = runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            val name = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val size = cursor.getColumnIndex(OpenableColumns.SIZE)
            MediaSelection(if (name >= 0) safeMediaName(cursor.getString(name).orEmpty()) else "", mime,
                if (size >= 0 && !cursor.isNull(size)) cursor.getLong(size).takeIf { it > 0 } else null)
        }
    }.getOrNull() ?: MediaSelection("", mime)
    if (selection.name.endsWith(".zip", true) || reported == "application/zip" ||
        reported == "application/x-zip-compressed") return ImportRow(null, selection, CopyProblem.UNSUPPORTED)
    return ImportRow(uri, selection)
}

/** ZIP and unknown binary exports keep the original chat handler, including its pairing check. */
internal fun routesToMedia(type: String?, rows: List<ImportRow>): Boolean = when (type) {
    "application/zip", "application/x-zip-compressed" -> false
    "application/octet-stream" -> rows.any {
        it.problem == null && it.selection.kind != null && !it.selection.name.endsWith(".zip", true)
    }
    else -> MediaKind.forMime(type) != null || type == "*/*"
}

internal data class ImportForm(
    val rows: List<ImportRow>, val title: String = "", val body: String = "", val private: Boolean = false,
    val batch: MediaBatch? = null, val copying: Int? = null,
    val attachTo: String? = null, val privateTarget: Boolean = false,
    val occurredAt: ZonedDateTime = ZonedDateTime.now().truncatedTo(ChronoUnit.MINUTES),
    val missingClockTime: Boolean = false,
) {
    // During a fall-back keep the offset the user saw. In a spring gap never move a clock silently.
    fun selectTime(wall: LocalDateTime): ImportForm {
        val selected = ZonedDateTime.ofLocal(wall, occurredAt.zone, occurredAt.offset)
        return if (selected.toLocalDateTime() == wall) copy(occurredAt = selected, missingClockTime = false)
        else copy(missingClockTime = true)
    }

    fun newBatch(now: Long = System.currentTimeMillis()): MediaBatch? {
        val at = occurredAt.toInstant().toEpochMilli()
        if (missingClockTime || at > now) return null
        return MediaBatch(title, body, private || privateTarget, savedAt = at, attachments = setOfNotNull(attachTo))
    }
}

/** Persist no URI, draft, or share text in saved state. A rotation retains this model only in memory. */
internal class MediaShareModel(application: Application) : AndroidViewModel(application) {
    private val app = application as TacitApp
    private val current = MutableStateFlow<ImportForm?>(null)
    val form = current.asStateFlow()
    private var operation: Job? = null

    fun open(uris: List<Uri?>, type: String? = null, attachTo: String? = null, privateTarget: Boolean = false) {
        if (operation?.isActive == true || current.value != null) return
        operation = viewModelScope.launch {
            val rows = withContext(Dispatchers.IO) {
                uris.map { app.inspectMedia(it, type) }.ifEmpty { listOf(app.inspectMedia(null, type)) }
            }
            current.value = ImportForm(rows, private = privateTarget, attachTo = attachTo, privateTarget = privateTarget)
        }
    }

    fun edit(change: ImportForm.() -> ImportForm) {
        val form = current.value ?: return
        if (form.batch == null) current.value = form.change()
    }

    fun close() {
        operation?.cancel()
        operation = null
        current.value = null
    }

    fun save(retry: Int? = null) {
        val form = current.value ?: return
        if (form.copying != null || (form.batch != null && retry == null)) return
        val indices = form.rows.indices.filter { i ->
            val row = form.rows[i]
            row.uri != null && row.savedId == null && if (retry == null) row.problem == null else
                i == retry && row.problem in setOf(CopyProblem.UNREADABLE, CopyProblem.NO_SPACE)
        }
        if (indices.isEmpty()) return
        val batch = form.batch ?: form.newBatch() ?: return
        var progress = form.copy(batch = batch, copying = indices.first(), title = "", body = "")
        current.value = progress
        operation = viewModelScope.launch {
            for (index in indices) {
                ensureActive()
                val row = progress.rows[index]
                current.value = progress.copy(copying = index)
                val result = try {
                    runInterruptible(Dispatchers.IO) {
                        val input = app.contentResolver.openInputStream(checkNotNull(row.uri)) ?: throw IOException()
                        input.use { stream ->
                            when (val saved = app.media.save(batch, index, row.selection, stream) { ensureActive() }) {
                                SaveMedia.Deleted -> row.copy(problem = CopyProblem.DELETED)
                                is SaveMedia.Saved -> row.copy(problem = null, savedId = saved.item.id, duplicate = saved.duplicate)
                            }
                        }
                    }
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: UnsupportedMedia) { row.copy(problem = CopyProblem.UNSUPPORTED) }
                catch (_: MediaSpaceRequired) { row.copy(problem = CopyProblem.NO_SPACE) }
                catch (_: Exception) { row.copy(problem = CopyProblem.UNREADABLE) }
                ensureActive()
                progress = progress.copy(rows = progress.rows.toMutableList().also { it[index] = result })
            }
            current.value = progress.copy(copying = null)
        }
    }
}
