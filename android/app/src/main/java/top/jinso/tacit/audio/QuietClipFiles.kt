package top.jinso.tacit.audio

import org.json.JSONObject
import java.io.File

/** The original remains authoritative until the encrypted index commits the cuts and this receipt
 * together. Finish interrupted renames before exposing either side to playback, deletion or backup.
 * Only one transfer can be in flight, under the audio lock. */
internal class QuietClipFiles(
    private val dir: File,
    private val seal: (String, ByteArray) -> ByteArray,
    private val sync: (File) -> Unit,
) {
    private val staging = File(dir, ".quiet-transfer")

    fun stage(source: String, pcm: ByteArray, replies: List<QuietClip>, retainSource: Boolean,
        nextId: String? = null, tail: ByteArray? = null): String {
        val original = file(dir, source)
        check(original.isFile && staging.mkdir())
        val modified = original.lastModified()
        val files = JSONObject()
        fun prepare(id: String, data: ByteArray, time: Long = modified) {
            val next = file(staging, id)
            val encrypted = seal(next.name, data)
            check(next.createNewFile())
            next.outputStream().use {
                it.write(encrypted)
                check(next.setLastModified(time))
                it.fd.sync()
            }
            check(next.readBytes().contentEquals(encrypted))
            files.put(id, next.cutDigest())
        }
        val boundary = pcm.size / 2
        var end = 0
        for (reply in replies) {
            check(!file(dir, reply.id).exists())
            val from = reply.range.first
            check(from in end until boundary && !reply.range.isEmpty())
            end = reply.range.last + 1
            check(end <= boundary + (tail?.size ?: 0) / 2)
            val part = ByteArray(2 * (end - from))
            try {
                pcm.copyInto(part, 0, 2 * from, 2 * minOf(end, boundary))
                if (end > boundary) checkNotNull(tail).copyInto(part, 2 * (boundary - from), 0, 2 * (end - boundary))
                prepare(reply.id, part)
            } finally { part.fill(0) }
        }
        if (retainSource) {
            silencePcm(pcm, replies.map { it.range.first..minOf(it.range.last, boundary - 1) })
            prepare(source, pcm)
        }
        if (tail != null) {
            val id = checkNotNull(nextId)
            silencePcm(tail, listOf(0 until end - boundary))
            prepare(id, tail, file(dir, id).lastModified())
        }
        sync(staging)
        sync(dir)
        return JSONObject().put("files", files).apply {
            if (!retainSource) put("discard", source)
        }.toString()
    }

    fun finish(receipt: String?) {
        if (receipt == null && !staging.exists()) return
        if (receipt != null) {
            val plan = JSONObject(receipt)
            val files = plan.getJSONObject("files")
            for (id in files.keys()) {
                val next = file(staging, id)
                val target = file(dir, id)
                val digest = files.getString(id)
                if (next.isFile) {
                    check(next.cutDigest() == digest)
                    check(next.renameTo(target))
                } else check(target.isFile && target.cutDigest() == digest)
            }
            if (plan.has("discard")) {
                // Make the new owners durable before retiring the last complete source.
                sync(dir)
                unlinkAudioFile(file(dir, plan.getString("discard")))
            }
        }
        // An uncommitted preparation has no owners. No normal PCM ever lives in this directory.
        if (staging.exists()) {
            for (part in checkNotNull(staging.listFiles())) {
                check(receipt == null && part.name.endsWith(".pcm.enc"))
                unlinkAudioFile(part)
            }
            check(staging.delete())
        }
        sync(dir)
    }

    private fun file(base: File, id: String): File {
        require(clipIdPattern.matches(id))
        val target = File(base, "$id.pcm.enc")
        check(!File(target.path + ".bak").exists() && !File(target.path + ".new").exists())
        return target
    }

    companion object {
        const val RECEIPT = "_quietTransfer"
    }
}
