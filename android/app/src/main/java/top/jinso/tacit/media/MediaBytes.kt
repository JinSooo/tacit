package top.jinso.tacit.media

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Authenticate each seekable block separately. MediaPlayer can request the last bytes of a
// large video before reading its first frame. No decrypted file or content URI is needed.
private const val BLOCK = 256 * 1024
private const val IV = 12
private const val OVERHEAD = IV + 16
private const val RESERVED_SPACE = 64L * 1024 * 1024

internal class MediaCipher(private val key: SecretKey) {
    fun seal(label: String, data: ByteArray, length: Int = data.size): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(label.toByteArray())
        check(cipher.iv.size == IV)
        return cipher.iv + cipher.doFinal(data, 0, length)
    }

    fun open(label: String, sealed: ByteArray): ByteArray {
        require(sealed.size >= OVERHEAD)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, sealed, 0, IV))
        cipher.updateAAD(label.toByteArray())
        return cipher.doFinal(sealed, IV, sealed.size - IV)
    }
}

internal const val MAX_MEDIA_BYTES = 8L * 1024 * 1024 * 1024
internal data class SavedMediaBytes(val kind: MediaKind, val mime: String, val size: Long, val digest: String)

internal fun MediaCipher.copyOriginal(
    id: String, selection: MediaSelection, input: InputStream, stage: File,
    checkActive: () -> Unit,
): SavedMediaBytes {
    val digest = MessageDigest.getInstance("SHA-256")
    val block = ByteArray(BLOCK)
    var size = 0L
    var type: Pair<MediaKind, String>? = null
    try {
        stage.outputStream().use { out ->
            while (true) {
                checkActive()
                var count = 0
                while (count < BLOCK) {
                    val read = input.read(block, count, BLOCK - count)
                    checkActive()
                    if (read == -1) break
                    if (read <= 0) throw IOException()
                    count += read
                }
                if (count == 0) break
                if (size + count > MAX_MEDIA_BYTES) throw UnsupportedMedia()
                if (type == null) type = mediaType(selection, block, count)
                if (stage.usableSpace < count + RESERVED_SPACE) throw MediaSpaceRequired()
                digest.update(block, 0, count)
                out.write(seal("media-v1/$id/${size / BLOCK}", block, count))
                size += count
                if (count < BLOCK) break
            }
            if (size == 0L) throw UnsupportedMedia()
            if (selection.size != null && selection.size != size) throw IOException()
            out.fd.sync()
        }
    } finally { block.fill(0) }
    val (kind, mime) = checkNotNull(type)
    return SavedMediaBytes(kind, mime, size, digest.digest().joinToString("") { "%02x".format(it) })
}

internal class MediaBytes(
    file: File, private val cipher: MediaCipher, private val id: String,
    val size: Long, private val available: () -> Boolean,
) : Closeable {
    private val input = RandomAccessFile(file, "r")
    private var number = -1L
    private var clear = ByteArray(0)
    private var closed = false

    init {
        if (input.length() != size + ((size + BLOCK - 1) / BLOCK) * OVERHEAD) {
            input.close()
            throw IOException()
        }
    }

    @Synchronized fun readAt(position: Long, buffer: ByteArray, offset: Int, count: Int): Int {
        if (closed || !available()) throw IOException()
        require(position >= 0 && count >= 0 && offset >= 0 && offset <= buffer.size - count)
        if (count == 0) return 0
        if (position >= size) return -1
        val bytes = minOf(count.toLong(), size - position).toInt()
        var copied = 0
        while (copied < bytes) {
            val at = position + copied
            val index = at / BLOCK
            if (number != index) {
                val length = minOf(BLOCK.toLong(), size - index * BLOCK).toInt()
                val sealed = ByteArray(length + OVERHEAD)
                input.seek(index * (BLOCK + OVERHEAD))
                input.readFully(sealed)
                val decrypted = cipher.open("media-v1/$id/$index", sealed)
                clear.fill(0)
                clear = decrypted
                number = index
            }
            val start = (at % BLOCK).toInt()
            val length = minOf(clear.size - start, bytes - copied)
            clear.copyInto(buffer, offset + copied, start, start + length)
            copied += length
        }
        return copied
    }

    fun stream() = object : InputStream() {
        private var position = 0L
        private val single = ByteArray(1)
        override fun read(): Int = if (read(single, 0, 1) == -1) -1 else single[0].toInt() and 255
        override fun read(buffer: ByteArray, off: Int, len: Int): Int =
            readAt(position, buffer, off, len).also { if (it > 0) position += it }
        override fun available() = minOf(size - position, Int.MAX_VALUE.toLong()).toInt()
        override fun skip(n: Long) = n.coerceIn(0, size - position).also { position += it }
    }

    @Synchronized override fun close() {
        if (closed) return
        closed = true
        clear.fill(0)
        input.close()
    }
}
