package top.jinso.tacit.backup

import java.io.IOException
import java.io.OutputStream
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import org.json.JSONObject
import top.jinso.tacit.sync.DeviceRemoved
import top.jinso.tacit.sync.DeviceStatus
import top.jinso.tacit.data.DriveJoin
import top.jinso.tacit.sync.base64url
import top.jinso.tacit.data.driveId
import top.jinso.tacit.sync.integer

private const val CHUNK_BYTES = 524_288

internal class DriveFailure(val state: DriveState) : Exception()

// The only sender in production is a direct, paired DeviceClient. No paths,
// keys, credentials or plaintext ever become fields of a transfer request.
internal class DriveTransfer(
    private val slot: String, private val send: (String, JSONObject) -> JSONObject,
) {
    fun archiveStorage(session: String?, active: () -> Unit): PhoneStorage =
        DriveArchiveStorage.connect(slot, session, active) { body -> send("backup.transfer", body) }

    private fun request(body: JSONObject): JSONObject = try {
        send("backup.transfer", body)
    } catch (e: DeviceStatus) {
        throw DriveFailure(when (e.status) {
            400, 403, 404, 426 -> DriveState.RECONFIRM
            507 -> DriveState.FULL
            503 -> DriveState.FOLDER
            else -> DriveState.UNCONFIRMED
        })
    } catch (_: DeviceRemoved) {
        throw DriveFailure(DriveState.RECONFIRM)
    } catch (_: IOException) {
        throw DriveFailure(DriveState.WAITING)
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        throw DriveFailure(DriveState.UNCONFIRMED)
    }

    fun upload(checkTransfer: () -> Unit, document: (PhoneDocumentSink) -> Unit): Long {
        require(driveId.matches(slot))
        checkTransfer()
        val status = request(JSONObject().put("action", "status"))
        if (status.opt("available") != true || DriveJoin.read(status, System.currentTimeMillis())?.slot != slot)
            throw DriveFailure(DriveState.RECONFIRM)
        checkTransfer()
        val begin = request(JSONObject().put("action", "begin").put("slot", slot))
        val upload = begin.opt("upload") as? String
        if (upload == null || !driveId.matches(upload)) throw DriveFailure(DriveState.UNCONFIRMED)
        fun action(name: String) = JSONObject().put("action", name).put("slot", slot).put("upload", upload)
        var last: Long? = null
        try {
            confirmed(begin, "chunk_bytes", CHUNK_BYTES.toLong())
            checkTransfer()
            document(object : PhoneDocumentSink {
                override fun writeVerified(active: () -> Unit, verify: () -> Unit, write: (() -> OutputStream) -> Unit) {
                    val chunks = Chunks { offset, data ->
                        checkTransfer()
                        val reply = request(action("chunk").put("offset", offset).put("data", data.base64url()))
                        confirmed(reply, "next", offset + data.size)
                    }
                    write { chunks }
                    val digest = chunks.complete()
                    // Last chance to stop a stale snapshot before the atomic replacement.
                    verify()
                    checkTransfer()
                    val result = request(action("finish").put("bytes", chunks.sent).put("sha256", digest))
                    val receipt = DriveJoin.read(result, System.currentTimeMillis())
                    if (receipt == null || receipt.slot != slot || receipt.last == null ||
                        receipt.bytes != chunks.sent || result.opt("sha256") != digest)
                        throw DriveFailure(DriveState.UNCONFIRMED)
                    last = receipt.last
                }
            })
            checkTransfer()
            return last ?: throw DriveFailure(DriveState.UNCONFIRMED)
        } finally {
            // Address only this upload, even after cancellation or a lost finish reply.
            if (last == null) try { request(action("abort")) } catch (_: Exception) { }
        }
    }

    private fun confirmed(reply: JSONObject, field: String, expected: Long) {
        if (runCatching { reply.integer(field) }.getOrNull() != expected) throw DriveFailure(DriveState.UNCONFIRMED)
    }

    // Never stage a second copy of the recordings. In particular, close() on
    // an exceptional exit must not flush an incomplete file or retry a chunk.
    private class Chunks(private val send: (Long, ByteArray) -> Unit) : OutputStream() {
        private val buffer = ByteArray(CHUNK_BYTES)
        private val digest = MessageDigest.getInstance("SHA-256")
        private var used = 0
        private var failed = false
        var sent = 0L
            private set

        override fun write(b: Int) {
            if (failed) throw DriveFailure(DriveState.UNCONFIRMED)
            buffer[used++] = b.toByte()
            if (used == buffer.size) emit()
        }

        override fun write(bytes: ByteArray, off: Int, len: Int) {
            if (failed) throw DriveFailure(DriveState.UNCONFIRMED)
            var position = off
            while (position < off + len) {
                val n = minOf(buffer.size - used, off + len - position)
                bytes.copyInto(buffer, used, position, position + n)
                used += n
                position += n
                if (used == buffer.size) emit()
            }
        }

        private fun emit() {
            failed = true
            send(sent, if (used == buffer.size) buffer else buffer.copyOf(used))
            digest.update(buffer, 0, used)
            sent += used
            used = 0
            failed = false
        }

        fun complete(): String {
            if (failed) throw DriveFailure(DriveState.UNCONFIRMED)
            if (used > 0) emit()
            check(sent > 0)
            return digest.digest().hexText()
        }
    }
}
