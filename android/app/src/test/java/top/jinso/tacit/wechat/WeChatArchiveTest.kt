package top.jinso.tacit.wechat

import org.apache.commons.compress.archivers.zip.ZipArchiveEntry
import org.apache.commons.compress.archivers.zip.ZipArchiveOutputStream
import org.apache.commons.compress.utils.SeekableInMemoryByteChannel
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.Charset
import java.time.ZoneId

class WeChatArchiveTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val text = "·甲\n2026年2月3日 01:02\n样本文字\n"
    private val transcript = "聊天记录.txt"

    @Test fun readsUtf8NamesWithOrWithoutFlagAndDataDescriptor() {
        for (flag in listOf(false, true)) {
            val archive = zip(Charsets.UTF_8, flag, transcript to text, "附件/图.jpg" to "fixture")
            val localFlags = archive[6].toInt() and 0xff or ((archive[7].toInt() and 0xff) shl 8)
            assertEquals(flag, localFlags and (1 shl 11) != 0)
            assertTrue(localFlags and (1 shl 3) != 0)
            assertEquals("样本文字", read(archive)?.single()?.body)
        }
    }

    @Test fun readsGbkNamesAndTextInsideSubdirectory() {
        val gbk = Charset.forName("GBK")
        val archive = zip(gbk, false, "聊天/$transcript" to text)
        assertEquals("样本文字", read(archive)?.single()?.body)
        assertEquals("样本文字", WeChatArchive.readPipe(archive.inputStream(), zone)?.single()?.body)
    }

    @Test fun canonicalNameWinsAndFallbackUsesMostMessages() {
        val second = "\n·乙\n2026年2月3日 01:03\n另一条\n"
        val candidates = arrayOf("one.txt" to text, "blank.txt" to "plain text", "long.TXT" to text + second)
        assertEquals(listOf("样本文字", "另一条"), read(zip(Charsets.UTF_8, false, *candidates))?.map { it.body })
        assertEquals("样本文字", read(zip(Charsets.UTF_8, false, *candidates, "sub/$transcript" to text))?.single()?.body)
        assertNull(read(zip(Charsets.UTF_8, false, *candidates, transcript to "invalid")))
    }

    @Test fun readsTextWithoutInflatingEarlierAttachments() {
        val archive = zip(Charsets.UTF_8, false, "image.jpg" to "broken image fixture", transcript to text)
        val header = ByteBuffer.wrap(archive).order(ByteOrder.LITTLE_ENDIAN)
        val offset = 30 + header.getShort(26) + header.getShort(28)
        archive[offset] = 0x07 // Invalid deflate block type; leave the ZIP directory untouched.
        assertEquals("样本文字", read(archive)?.single()?.body)
    }

    @Test fun rejectsOversizedTextNonZipAndArchivesWithoutText() {
        val tooLong = text + "a".repeat(16 * 1024 * 1024)
        assertNull(read(zip(Charsets.UTF_8, false, transcript to tooLong)))
        assertNull(read(zip(Charsets.UTF_8, false, "sample.txt" to tooLong)))
        assertNull(read(text.toByteArray()))
        assertNull(read(zip(Charsets.UTF_8, false, "image.jpg" to text)))
    }

    private fun read(bytes: ByteArray): List<WeChatMessage>? =
        SeekableInMemoryByteChannel(bytes).use { WeChatArchive.read(it, zone) }

    private fun zip(charset: Charset, utf8Flag: Boolean, vararg entries: Pair<String, String>): ByteArray {
        val bytes = ByteArrayOutputStream()
        ZipArchiveOutputStream(bytes).use { zip ->
            zip.setEncoding(charset.name())
            zip.setUseLanguageEncodingFlag(utf8Flag)
            for ((name, text) in entries) {
                zip.putArchiveEntry(ZipArchiveEntry(name))
                zip.write(text.toByteArray(charset))
                zip.closeArchiveEntry()
            }
        }
        return bytes.toByteArray()
    }
}
