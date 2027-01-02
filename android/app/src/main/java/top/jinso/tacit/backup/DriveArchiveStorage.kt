package top.jinso.tacit.backup

import java.io.IOException
import java.util.concurrent.CancellationException
import org.json.JSONObject
import top.jinso.tacit.data.DriveJoin
import top.jinso.tacit.data.driveId
import top.jinso.tacit.sync.DeviceRemoved
import top.jinso.tacit.sync.DeviceStatus
import top.jinso.tacit.sync.base64url
import top.jinso.tacit.sync.decode64
import top.jinso.tacit.sync.integer

private const val CHUNK = 512 * 1024
private val digest = Regex("[0-9a-f]{64}")
private val objectName = Regex("tacit-phone-v1-[0-9a-f]{32}-(index|(?:point|pcm|text|lines)-[0-9a-f]{64})")

/** Only encrypted objects in this phone's own directory. No path, account or recovery key goes over the wire. */
internal fun phoneArchiveLimit(name: String): Int {
    cloudCheck(objectName.matches(name))
    return if ("-pcm-" in name || "-text-" in name) 1024 * 1024 + 28 else 16 * 1024 * 1024 + 28
}

private fun exchange(send: (JSONObject) -> JSONObject, request: JSONObject): JSONObject = try {
    send(request)
} catch (e: CancellationException) { throw e }
catch (e: DeviceStatus) {
    val issue = when (e.status) {
        400, 401, 403, 404, 426 -> CloudIssue.ACCESS
        409 -> CloudIssue.CHANGED
        422 -> if (request.optString("action") == "archive-read" && request.optBoolean("head") &&
            "-pcm-" in request.optString("name")) CloudIssue.INVALID else CloudIssue.CHANGED
        507 -> CloudIssue.FULL
        else -> CloudIssue.OFFLINE
    }
    // A full disk can prevent the desktop receipt write after the catalog
    // rename. Until we read back the head, that publication is uncertain.
    val rejected = e.status in setOf(400, 401, 403, 404, 409, 426) ||
        (e.status == 507 && request.optString("action") != "archive-finish")
    throw CloudFailure(issue, writeRejected = rejected)
} catch (_: DeviceRemoved) { throw CloudFailure(CloudIssue.ACCESS) }
catch (e: CloudFailure) { throw e }
catch (_: IOException) { throw CloudFailure(CloudIssue.OFFLINE) }

/**
 * The encrypted index is published last. A readback here only proves the main
 * computer can read its copy. A sync client may not have uploaded it yet.
 */
internal class DriveArchiveStorage private constructor(
    private val slot: String, private val session: String, private val active: () -> Unit,
    private val send: (JSONObject) -> JSONObject,
) : PhoneStorage {
    companion object {
        fun connect(slot: String, expected: String?, active: () -> Unit, send: (JSONObject) -> JSONObject): DriveArchiveStorage {
            cloudCheck(driveId.matches(slot))
            cloudCheck(expected != null && digest.matches(expected), CloudIssue.ACCESS)
            active()
            val reply = exchange(send, JSONObject().put("action", "status"))
            active()
            val session = reply.opt("archive_session") as? String ?: throw CloudFailure(CloudIssue.ACCESS)
            val offer = DriveJoin.read(reply, System.currentTimeMillis())
            cloudCheck(reply.opt("available") == true && offer?.slot == slot &&
                offer.archiveSession == expected && session == expected, CloudIssue.ACCESS)
            return DriveArchiveStorage(slot, session, active, send)
        }
    }

    private fun action(name: String) = JSONObject().put("action", "archive-" + name)
        .put("slot", slot).put("session", session)

    private fun request(body: JSONObject): JSONObject {
        active()
        val reply = exchange(send, body)
        active()
        return reply
    }

    override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
        val maximum = phoneArchiveLimit(name)
        fun fetch(offset: Int) = request(action("read").put("name", name).put("head", head).put("offset", offset))
        var next = fetch(0)
        if (next.opt("found") == false) return null
        val size = next.integer("bytes")
        val tag = next.opt("tag") as? String ?: throw CloudFailure(CloudIssue.INVALID)
        cloudCheck(next.opt("found") == true && digest.matches(tag) && size in 28L..maximum.toLong())
        if (head) return RemoteBytes(ByteArray(0), tag, size)
        cloudCheck(size <= limit)
        val bytes = ByteArray(size.toInt())
        var position = 0
        while (position < bytes.size) {
            if (position > 0) next = fetch(position)
            cloudCheck(next.opt("found") == true && next.opt("tag") == tag &&
                next.integer("bytes") == size && next.integer("offset") == position.toLong(), CloudIssue.CHANGED)
            val encoded = next.opt("data") as? String ?: throw CloudFailure(CloudIssue.INVALID)
            val count = minOf(bytes.size - position, CHUNK)
            cloudCheck(encoded.length == (count * 4 + 2) / 3)
            try { encoded.decode64(count).copyInto(bytes, position) }
            catch (_: IllegalArgumentException) { throw CloudFailure(CloudIssue.INVALID) }
            position += count
        }
        active()
        cloudCheck(sha256(bytes).hexText() == tag, CloudIssue.CHANGED)
        return RemoteBytes(bytes, tag)
    }

    override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
        cloudCheck(bytes.size in 28..phoneArchiveLimit(name))
        cloudCheck(priorTag == null || !create && digest.matches(priorTag))
        // A new block never replaces an existing one. Only a caller holding a
        // matching tag can change the index. Never unconditionally retry a PUT.
        val hash = sha256(bytes).hexText()
        val begin = action("begin").put("name", name).put("bytes", bytes.size).put("sha256", hash)
        if (priorTag == null) begin.put("create", true) else begin.put("prior", priorTag)
        active()
        val started = exchange(send, begin)
        val upload = started.opt("upload") as? String ?: throw CloudFailure(CloudIssue.INVALID)
        cloudCheck(driveId.matches(upload))
        fun step(type: String) = action(type).put("upload", upload)
        var finished = false
        try {
            active()
            cloudCheck(started.integer("chunk_bytes") == CHUNK.toLong())
            var offset = 0
            while (offset < bytes.size) {
                val end = minOf(bytes.size, offset + CHUNK)
                val data = bytes.copyOfRange(offset, end).base64url()
                val reply = request(step("chunk").put("offset", offset).put("data", data))
                cloudCheck(reply.integer("next") == end.toLong(), CloudIssue.CHANGED)
                offset = end
            }
            // A generation can be withdrawn during the last block. For the
            // index, recheck the sender's snapshot before the final rename.
            beforeRetry?.invoke()
            val receipt = request(step("finish").put("bytes", bytes.size).put("sha256", hash))
            cloudCheck(receipt.integer("bytes") == bytes.size.toLong() && receipt.opt("tag") == hash, CloudIssue.CHANGED)
            finished = true
        } finally {
            if (!finished) try { exchange(send, step("abort")) } catch (_: Exception) { }
        }
    }

    override fun canDelete(obj: RemoteBytes) = false
    override fun delete(name: String, tag: String, version: String?) = throw CloudFailure(CloudIssue.UNSUPPORTED)
}
