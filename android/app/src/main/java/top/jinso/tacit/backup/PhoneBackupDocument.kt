package top.jinso.tacit.backup

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.security.DigestInputStream
import java.security.DigestOutputStream
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

// A single phone point, never an extracted directory. Big-endian frames:
// u8 name length, ASCII object name, i32 ciphertext length, ciphertext.
// A zero name length ends the authenticated stream, followed by its 32-byte tag.
private val magic = "TACIT-PHONE-FILE-1\n".toByteArray()
internal const val DOCUMENT_BLOCKS = 100_000
private const val MAX_BYTES = 64L * 1024 * 1024 * 1024
private const val BUFFER = 64 * 1024

internal class IncompleteDocument : IOException()

// A direct transfer must check the snapshot again after the final buffered
// bytes arrive and before asking the computer to replace its previous file.
internal interface PhoneDocumentSink {
    fun writeVerified(active: () -> Unit, verify: () -> Unit = {}, write: (() -> OutputStream) -> Unit)
}

/** Only for new CreateDocument results. Never discard an OpenDocument source. */
internal class PhoneDocumentTarget(
    private val open: () -> OutputStream, private val readBack: () -> InputStream,
    private val discard: () -> Unit,
) : PhoneDocumentSink {
    // Even a busy worker or a cancellation before the IO dispatch can leave an
    // empty document. Enter this guard before the first suspension point.
    suspend fun create(action: suspend () -> Unit) {
        try { action() }
        catch (failure: Throwable) {
            // Return to the original dispatcher before restoring its cancelled
            // job, so a cleanup failure remains attached to the original error.
            withContext(NonCancellable) {
                try { withContext(Dispatchers.IO) { discard() } }
                catch (_: Exception) { failure.addSuppressed(IncompleteDocument()) }
            }
            throw failure
        }
    }

    // Closing a provider stream does not prove every byte was written, nor can
    // reading it back tell us whether the provider has finished a cloud upload.
    override fun writeVerified(active: () -> Unit, verify: () -> Unit, write: (() -> OutputStream) -> Unit) {
        val digest = MessageDigest.getInstance("SHA-256")
        var size = 0L
        write {
            active()
            object : DigestOutputStream(open(), digest) {
                override fun write(b: Int) { super.write(b); size++ }
                override fun write(bytes: ByteArray, off: Int, len: Int) {
                    super.write(bytes, off, len)
                    size += len
                }
            }
        }
        active()
        cloudCheck(size > 0, CloudIssue.OUTPUT)
        val expected = digest.digest()
        readBack().use { input ->
            val buffer = ByteArray(BUFFER)
            try {
                while (size > 0) {
                    active()
                    val n = input.read(buffer, 0, minOf(buffer.size.toLong(), size).toInt())
                    cloudCheck(n > 0, CloudIssue.OUTPUT)
                    digest.update(buffer, 0, n)
                    size -= n
                }
                cloudCheck(input.read() == -1 && digest.digest().contentEquals(expected), CloudIssue.OUTPUT)
            } finally { buffer.fill(0) } // The separate WAV export is plaintext.
        }
        active()
    }
}

internal enum class DocumentPart { PREVIEW, TEXT, AUDIO, VERIFY }

internal class PhoneBackupDocument(
    private val cache: File, private val localEpoch: () -> String,
    private val active: () -> Unit = {}, private val journal: PhoneIndexJournal? = null,
) {
    fun save(
        key: String, target: PhoneDocumentSink, epoch: String,
        archive: (OutputStream) -> Unit, recordings: () -> List<PhoneClip>,
        verifyBlock: () -> Unit, verify: () -> Unit,
    ) {
        PhoneBackup(null, key, active).use { backup ->
            target.writeVerified(active, verify) { open ->
                val digest = MessageDigest.getInstance("SHA-256")
                DataOutputStream(DigestOutputStream(open().buffered(), digest)).use { out ->
                    out.write(magic)
                    var total = 0L
                    backup.writeDocument(epoch, archive, recordings) { name, bytes ->
                        active()
                        verifyBlock()
                        total += bytes.size
                        cloudCheck(total <= MAX_BYTES && bytes.size <= backup.documentObject(name).limit, CloudIssue.FULL)
                        out.writeByte(name.length)
                        out.writeBytes(name)
                        out.writeInt(bytes.size)
                        out.write(bytes)
                    }
                    active()
                    verify()
                    out.writeByte(0)
                    out.write(backup.documentTag(digest.digest()))
                }
            }
            verify()
        }
    }

    // A provider may serve different bytes on the next open. Authenticate the
    // complete file on each action, then use only the private, immutable copy.
    fun <T> read(
        key: String, open: () -> InputStream, part: DocumentPart, expected: PhonePoint?, day: PhoneAudioDay? = null,
        use: (PhoneBackup, PhonePoint) -> T,
    ): T {
        active()
        cloudCheck(day == null || (part == DocumentPart.AUDIO && day.point == expected), CloudIssue.CHANGED)
        val file = File.createTempFile("phone-document-", ".tmp", cache)
        try {
            return RandomAccessFile(file, "rw").use { disk ->
                // Android keeps this descriptor usable and releases it on process death.
                file.delete()
                val storage = PhoneDocumentStorage(disk)
                PhoneBackup(storage, key, active, journal = journal).use { backup ->
                    val digest = MessageDigest.getInstance("SHA-256")
                    DataInputStream(DigestInputStream(open().buffered(BUFFER), digest)).use { input ->
                        try {
                            cloudCheck(ByteArray(magic.size).also(input::readFully).contentEquals(magic))
                            storage.load(input, backup, part, active, day?.ids?.toHashSet())
                            val tag = backup.documentTag(digest.digest())
                            cloudCheck(MessageDigest.isEqual(tag, ByteArray(tag.size).also(input::readFully)) && input.read() == -1)
                        } catch (_: EOFException) { throw CloudFailure(CloudIssue.INVALID) }
                    }
                    active()
                    val point = backup.documentPoint(storage.names, localEpoch)
                    cloudCheck(expected == null || expected == point, CloudIssue.CHANGED)
                    use(backup, point)
                }
            }
        } finally { file.delete() }
    }
}

// Retain only the selected kind of ciphertext and the two indexes. Object names
// are map keys, never paths. One scratch descriptor also handles large clip sets.
internal class PhoneDocumentStorage(private val disk: RandomAccessFile) : PhoneStorage {
    private class Entry(val offset: Long, val size: Int, val audioChecked: Boolean = false)
    fun checkedAudio(name: String) = entries[name]?.audioChecked == true
    private val entries = hashMapOf<String, Entry>()
    val names: Set<String> get() = entries.keys

    fun load(input: DataInputStream, backup: PhoneBackup, part: DocumentPart, active: () -> Unit, selected: Set<String>? = null) {
        val buffer = ByteArray(BUFFER)
        var total = 0L
        var previous: DocumentObject? = null
        while (previous != DocumentObject.CATALOG) {
            active()
            val length = input.readUnsignedByte()
            cloudCheck(length > 0 && entries.size < DOCUMENT_BLOCKS + 1)
            val name = String(ByteArray(length).also(input::readFully), Charsets.US_ASCII)
            val kind = backup.documentObject(name)
            // Reject a second manifest or out-of-order objects before staging
            // their payloads, including during a metadata-only preview.
            cloudCheck(when (previous) {
                null -> kind == DocumentObject.TEXT
                DocumentObject.TEXT -> kind != DocumentObject.CATALOG
                DocumentObject.PCM -> kind == DocumentObject.PCM || kind == DocumentObject.POINT
                DocumentObject.POINT -> kind == DocumentObject.CATALOG
                DocumentObject.CATALOG -> false
            })
            previous = kind
            val size = input.readInt()
            cloudCheck(name !in entries && size in 29..kind.limit && size <= MAX_BYTES - total)
            total += size
            // Preview already reads the entire file to verify its tag. Check
            // audio in that pass rather than copying it all onto the new phone.
            if (part == DocumentPart.VERIFY && kind == DocumentObject.PCM) {
                val bytes = ByteArray(size).also(input::readFully)
                backup.checkAudioBlock(name.substringAfterLast('-'), bytes)
                entries[name] = Entry(-1, size, audioChecked = true)
                continue
            }
            val keep = when (kind) {
                DocumentObject.TEXT -> part == DocumentPart.TEXT || part == DocumentPart.VERIFY
                DocumentObject.PCM -> part == DocumentPart.AUDIO && (selected == null || name.substringAfterLast('-') in selected)
                else -> true
            }
            entries[name] = Entry(if (keep) disk.filePointer else -1, size)
            var left = size
            while (left > 0) {
                active()
                val n = minOf(left, buffer.size)
                input.readFully(buffer, 0, n)
                if (keep) disk.write(buffer, 0, n)
                left -= n
            }
        }
        cloudCheck(input.readUnsignedByte() == 0)
    }

    override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
        val entry = entries[name] ?: return null
        if (head) return RemoteBytes(byteArrayOf(), length = entry.size.toLong())
        cloudCheck(entry.size <= limit && entry.offset >= 0)
        disk.seek(entry.offset)
        return RemoteBytes(ByteArray(entry.size).also(disk::readFully))
    }

    override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?): Nothing =
        throw CloudFailure(CloudIssue.UNSUPPORTED)
    override fun delete(name: String, tag: String, version: String?): Nothing = throw CloudFailure(CloudIssue.UNSUPPORTED)
}
