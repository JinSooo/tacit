package top.jinso.tacit.audio

import java.io.RandomAccessFile
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.concurrent.CancellationException
import org.json.JSONObject

/** Only the pinned export has a redundant output matrix. The native decoder
 * uses embed_tokens for both directions. Keep every other weight bit-for-bit. */
internal object TiedWeights {
    private val head = Regex(""""thinker\.lm_head\.weight":\{[^{}]+\},""")
    private val offsets = Regex(""""data_offsets":\[(\d+),(\d+)\]""")
    private fun MessageDigest.hex() = digest().joinToString("") { "%02x".format(it) }

    private val embeddingField = Regex(""""thinker\.model\.embed_tokens\.weight":\{[^{}]+\}""")

    private fun repack(header: ByteArray, removed: Long, restore: Boolean): Long {
        val text = header.decodeToString().trimEnd()
        val json = JSONObject(text)
        fun range(name: String) = json.getJSONObject(name).getJSONArray("data_offsets")
        val embedding = range("thinker.model.embed_tokens.weight")
        val end = embedding.getLong(0)
        require(end >= 0 && embedding.getLong(1) == end + removed)
        val start = if (restore) end else end - removed
        require(start >= 0)
        if (!restore) {
            val matrix = range("thinker.lm_head.weight")
            require(matrix.getLong(0) == start && matrix.getLong(1) == end)
        }
        // The original lm_head immediately preceded the identical embedding. Keep the pinned
        // export's exact field order, offsets and padded header length in both directions.
        val delta = if (restore) removed else -removed
        val shifted = offsets.replace(if (restore) text else head.replaceFirst(text, "")) { match ->
            val a = match.groupValues[1].toLong()
            val b = match.groupValues[2].toLong()
            if (a >= end) "\"data_offsets\":[" + (a + delta) + "," + (b + delta) + "]"
            else { require(b <= start); match.value }
        }
        val packed = (if (restore) {
            require(!json.has("thinker.lm_head.weight"))
            val duplicate = checkNotNull(embeddingField.find(text)).value
                .replaceFirst("thinker.model.embed_tokens.weight", "thinker.lm_head.weight")
            val at = checkNotNull(embeddingField.find(shifted)).range.first
            shifted.substring(0, at) + duplicate + "," + shifted.substring(at)
        } else shifted).encodeToByteArray()
        require(packed.size <= header.size)
        header.fill(32)
        packed.copyInto(header)
        return start
    }

    fun partial(file: File) = File(file.parentFile, "." + file.name + ".tied-part")

    /** Called only inside LocalTranscription's single download lock. */
    fun compact(file: File, model: SpeechModelResource, cancellation: ModelDownloadCancellation) =
        rewrite(file, model, cancellation, restore = false)

    fun restore(file: File, model: SpeechModelResource) =
        rewrite(file, model, ModelDownloadCancellation(), restore = true)

    private fun rewrite(file: File, model: SpeechModelResource, cancellation: ModelDownloadCancellation,
                        restore: Boolean): Boolean {
        val (small, digest) = model.alternates.singleOrNull() ?: return false
        if (small !in 1 until model.bytes) return false
        val sourceSize = if (restore) small else model.bytes
        val sourceHash = if (restore) digest else model.sha256
        val size = if (restore) model.bytes else small
        val hash = if (restore) model.sha256 else digest
        val part = partial(file)
        try {
            cancellation.check()
            if (part.exists() && !part.delete()) return false
            if (file.length() != sourceSize) return false
            if (file.parentFile!!.usableSpace < size + 128L * 1024 * 1024) {
                if (restore) throw AudioFileFormats.SpaceRequired()
                return false
            }
            val stamp = file.lastModified()
            val original = MessageDigest.getInstance("SHA-256")
            val removed = model.bytes - small
            val buffer = ByteArray(1024 * 1024)
            RandomAccessFile(file, "r").use { input ->
                val prefix = ByteArray(8).also { input.readFully(it) }
                val n = ByteBuffer.wrap(prefix).order(ByteOrder.LITTLE_ENDIAN).long
                if (n !in 1L..buffer.size.toLong()) return false
                val header = ByteArray(n.toInt()).also { input.readFully(it) }
                original.update(prefix)
                original.update(header)
                val skip = repack(header, removed, restore)
                require(skip in 0..(small - 8 - n - removed))
                part.outputStream().use { out ->
                    out.write(prefix)
                    out.write(header)
                    fun consume(bytes: Long, keep: Boolean, authenticate: Boolean = true) {
                        var left = bytes
                        while (left > 0) {
                            cancellation.check()
                            val count = minOf(buffer.size.toLong(), left).toInt()
                            input.readFully(buffer, 0, count)
                            if (authenticate) original.update(buffer, 0, count)
                            if (keep) out.write(buffer, 0, count)
                            left -= count
                        }
                    }
                    consume(skip, true)
                    if (restore) {
                        consume(removed, keep = true, authenticate = false)
                        input.seek(8 + n + skip)
                    } else consume(removed, keep = false)
                    consume(small - 8 - n - skip, keep = true)
                    if (input.read() != -1 || original.hex() != sourceHash) return false
                    out.fd.sync()
                }
            }
            val packed = MessageDigest.getInstance("SHA-256")
            part.inputStream().use { input ->
                while (true) {
                    cancellation.check()
                    val count = input.read(buffer)
                    if (count < 0) break
                    packed.update(buffer, 0, count)
                }
            }
            cancellation.check()
            return part.length() == size && packed.hex() == hash && file.length() == sourceSize &&
                file.lastModified() == stamp && part.renameTo(file)
        } catch (e: CancellationException) {
            throw e
        } catch (e: AudioFileFormats.SpaceRequired) {
            throw e
        } catch (_: Exception) {
            return false // The last verified file remains authoritative.
        } finally {
            part.delete()
        }
    }
}
