package top.jinso.tacit.wechat

import org.apache.commons.compress.archivers.zip.ZipArchiveEntry
import org.apache.commons.compress.archivers.zip.ZipFile
import org.apache.commons.compress.utils.SeekableInMemoryByteChannel
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.InputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.SeekableByteChannel
import java.nio.charset.CharacterCodingException
import java.nio.charset.Charset
import java.time.ZoneId
import java.util.zip.CRC32
import java.util.zip.ZipException

internal object WeChatArchive {
    private const val TEXT_LIMIT = 16 * 1024 * 1024
    // A pipe cannot seek past compressed attachments. Keep the fallback bounded and in memory.
    private const val PIPE_LIMIT = 64 * 1024 * 1024
    private val transcriptNames = setOf("聊天记录.txt", "Chat History.txt", "聊天記錄.txt")
    private val signature = byteArrayOf(0x50, 0x4B, 0x03, 0x04)
    private val gbk = Charset.forName("GBK")

    fun readPipe(input: InputStream, zone: ZoneId): List<WeChatMessage>? {
        val header = ByteArray(signature.size)
        DataInputStream(input).readFully(header)
        if (!header.contentEquals(signature)) return null
        val archive = input.readBounded(PIPE_LIMIT, initial = header)
        return SeekableInMemoryByteChannel(archive).use { read(it, zone) }
    }

    fun read(channel: SeekableByteChannel, zone: ZoneId): List<WeChatMessage>? {
        val header = ByteBuffer.allocate(signature.size)
        while (header.hasRemaining()) if (channel.read(header) < 0) return null
        if (!header.array().contentEquals(signature)) return null
        channel.position(0)
        // Read through the central directory so even deflated attachments before the TXT can be bypassed.
        ZipFile.builder().setSeekableByteChannel(channel).setCharset(Charsets.ISO_8859_1)
            .setUseUnicodeExtraFields(false).get().use { zip ->
                val candidates = zip.entries.asSequence().filterNot { it.isDirectory }
                    .map { it to entryName(it) }
                    .filter { (_, name) -> name.endsWith(".txt", ignoreCase = true) }.toList()
                val exact = candidates.firstOrNull { (_, name) -> name in transcriptNames }
                    ?: candidates.firstOrNull { (_, name) ->
                        name.substringAfterLast('/').substringAfterLast('\\') in transcriptNames
                    }
                if (exact != null) return readEntry(zip, exact.first, zone)
                return candidates.asSequence().mapNotNull { (entry, _) ->
                    // An oversized fallback candidate is unreadable; it cannot displace a valid transcript.
                    try {
                        readEntry(zip, entry, zone)
                    } catch (error: IOException) {
                        if (Thread.currentThread().isInterrupted) throw error
                        null
                    }
                }.maxByOrNull { it.size }
            }
    }

    private fun entryName(entry: ZipArchiveEntry): String {
        if (entry.generalPurposeBit.usesUTF8ForNames()) return entry.name
        val raw = entry.rawName
        return decode(raw, Charsets.UTF_8) ?: decode(raw, gbk) ?: entry.name
    }

    private fun readEntry(zip: ZipFile, entry: ZipArchiveEntry, zone: ZoneId): List<WeChatMessage>? {
        if (entry.size !in 0..TEXT_LIMIT.toLong() || !zip.canReadEntryData(entry)) return null
        val bytes = zip.getInputStream(entry).use { it.readBounded(TEXT_LIMIT) }
        val crc = CRC32().apply { update(bytes) }.value
        if (entry.size != bytes.size.toLong() || entry.crc != crc) return null
        val text = decode(bytes, Charsets.UTF_8) ?: decode(bytes, gbk) ?: return null
        return parseWeChatTranscript(text, zone)
    }

    private fun decode(bytes: ByteArray, charset: Charset): String? = try {
        charset.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
    } catch (_: CharacterCodingException) {
        null
    }

    private fun InputStream.readBounded(limit: Int, initial: ByteArray = byteArrayOf()): ByteArray {
        val result = ByteArrayOutputStream()
        result.write(initial)
        val buffer = ByteArray(8192)
        while (true) {
            val read = read(buffer)
            if (read < 0) return result.toByteArray()
            if (read > limit - result.size()) throw ZipException("WeChat share exceeds the read limit")
            result.write(buffer, 0, read)
        }
    }
}
