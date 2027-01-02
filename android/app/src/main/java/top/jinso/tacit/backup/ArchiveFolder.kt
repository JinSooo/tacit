package top.jinso.tacit.backup

import android.content.Context
import android.content.ContentResolver
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

// Never pass a source document to discardExport, even when a transfer is
// cancelled before opening its stream. Document IDs are opaque, not paths.
internal suspend fun ContentResolver.outsideFolder(tree: Uri, output: Uri): Boolean {
    if (tree.scheme != "content" || output.scheme != "content" ||
        tree.authority.isNullOrBlank() || output.authority.isNullOrBlank()) return false
    if (!tree.authority.equals(output.authority, ignoreCase = true)) return true
    return try {
        val parent = DocumentsContract.getTreeDocumentId(tree)
        val file = DocumentsContract.getDocumentId(output)
        if (file.isBlank() || parent.isBlank() || parent == file) return false
        if (Build.VERSION.SDK_INT >= 29) {
            val folder = DocumentsContract.buildDocumentUriUsingTree(tree, parent)
            !DocumentsContract.isChildDocument(this, folder, output)
        } else {
            outsideArchiveTree(parent, file) { id, columns ->
                query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, id), columns, null, null, null)
            }
        }
    } catch (e: CancellationException) { throw e }
    catch (_: Exception) { false }
}

// Android 9 has no public isChildDocument. Only inspect IDs and types within
// the granted tree. A partial or unavailable listing cannot prove separation.
internal suspend fun outsideArchiveTree(
    parent: String, file: String, children: (String, Array<String>) -> Cursor?,
): Boolean {
    val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE)
    val pending = ArrayDeque<String>()
    val seen = hashSetOf(parent)
    pending.add(parent)
    val context = currentCoroutineContext()
    while (pending.isNotEmpty()) {
        context.ensureActive()
        val cursor = children(pending.removeFirst(), columns) ?: return false
        cursor.use {
            val id = it.getColumnIndexOrThrow(columns[0])
            val type = it.getColumnIndexOrThrow(columns[1])
            while (it.moveToNext()) {
                context.ensureActive()
                val child = it.getString(id)
                val mime = it.getString(type)
                if (child.isNullOrBlank() || child == file || mime.isNullOrBlank()) return false
                if (mime == Document.MIME_TYPE_DIR && seen.add(child)) pending.add(child)
            }
            if (it.extras.getBoolean(DocumentsContract.EXTRA_LOADING) ||
                it.extras.containsKey(DocumentsContract.EXTRA_ERROR)) return false
        }
    }
    return true
}

/**
 * A single SAF grant, no persisted URI permission. Only accept direct children
 * of the folder the user selected. Re-list at every catalog check: providers
 * may replace their opaque document ID when a new index arrives.
 */
internal class ArchiveFolder(
    context: Context, private val tree: Uri, private val active: () -> Unit = {},
) : PhoneStorage {
    private val resolver = context.applicationContext.contentResolver
    private var children: Map<String, String>? = null

    private fun list(): Map<String, String> {
        cloudCheck(tree.scheme == "content" && DocumentsContract.isTreeUri(tree), CloudIssue.ADDRESS)
        val parent = DocumentsContract.getTreeDocumentId(tree)
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent)
        val columns = arrayOf(Document.COLUMN_DISPLAY_NAME, Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE)
        val rows = resolver.query(uri, columns, null, null, null) ?: throw CloudFailure(CloudIssue.OFFLINE)
        val files = HashMap<String, String>()
        rows.use {
            val name = it.getColumnIndexOrThrow(columns[0])
            val id = it.getColumnIndexOrThrow(columns[1])
            val mime = it.getColumnIndexOrThrow(columns[2])
            while (it.moveToNext()) {
                active()
                val file = it.getString(name) ?: continue
                if (!file.startsWith("tacit-phone-v1-") || file.length > 128) continue
                val document = it.getString(id)
                cloudCheck(!document.isNullOrBlank() && document != parent &&
                    it.getString(mime) != Document.MIME_TYPE_DIR && files.put(file, document) == null, CloudIssue.CHANGED)
            }
            cloudCheck(!it.extras.getBoolean(DocumentsContract.EXTRA_LOADING), CloudIssue.OFFLINE)
        }
        return files
    }

    override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
        active()
        val maximum = phoneArchiveLimit(name)
        try {
            if (children == null || name.endsWith("-index")) children = list()
            val id = children?.get(name) ?: return null
            val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
            val bytes = resolver.openInputStream(uri)?.use {
                readArchiveObject(it, if (head) maximum else minOf(maximum, limit), active)
            } ?: throw CloudFailure(CloudIssue.MISSING)
            val tag = sha256(bytes).hexText()
            active()
            return RemoteBytes(if (head) ByteArray(0) else bytes, tag, bytes.size.toLong())
        } catch (e: CancellationException) { throw e }
        catch (e: CloudFailure) { throw e }
        catch (_: SecurityException) { throw CloudFailure(CloudIssue.ACCESS) }
        catch (_: IOException) { throw CloudFailure(CloudIssue.OFFLINE) }
        catch (_: IllegalArgumentException) { throw CloudFailure(CloudIssue.INVALID) }
    }

    override fun canDelete(obj: RemoteBytes) = false
    override fun delete(name: String, tag: String, version: String?) = throw CloudFailure(CloudIssue.UNSUPPORTED)
    override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) =
        throw CloudFailure(CloudIssue.UNSUPPORTED)
}

// SAF providers need not have a reliable size until a download completes.
internal fun readArchiveObject(stream: InputStream, limit: Int, active: () -> Unit): ByteArray {
    cloudCheck(limit in 28..(16 * 1024 * 1024 + 28))
    val buffer = ByteArray(minOf(limit, 64 * 1024))
    val bytes = ByteArrayOutputStream(buffer.size)
    while (true) {
        active()
        val n = stream.read(buffer, 0, minOf(limit + 1 - bytes.size(), buffer.size))
        if (n < 0) break
        cloudCheck(n > 0 && bytes.size() + n <= limit)
        bytes.write(buffer, 0, n)
    }
    cloudCheck(bytes.size() >= 28)
    return bytes.toByteArray()
}
