package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import top.jinso.tacit.data.OperationError
import top.jinso.tacit.data.OperationBatch
import top.jinso.tacit.data.OperationFailure
import top.jinso.tacit.data.OperationJournal
import top.jinso.tacit.data.OperationMail
import org.json.JSONObject
import java.io.FileNotFoundException
import java.io.IOException
import java.net.SocketTimeoutException

internal const val PUBLISH_OPERATIONS = "operations.publish"

internal fun OperationBatch.acknowledgedBy(reply: JSONObject): Boolean =
    matchesReceipt(reply.integer("accepted"), reply.integer("gaps"))

internal fun operationFailure(error: Exception, local: Boolean = false): OperationFailure {
    val status = when (error) {
        is DeviceStatus -> error.status
        is RelayStatus -> error.status
        is DeviceRemoved -> 401
        else -> null
    }
    val code = when {
        error is CancellationException || error is InterruptedException -> OperationError.INTERRUPTED
        status in setOf(401, 403) || error is SecurityException -> OperationError.PERMISSION
        status in setOf(400, 413, 422) || error is EnvelopeTooLarge || error is IllegalArgumentException -> OperationError.INVALID_INPUT
        status in setOf(429, 503, 507) -> OperationError.STORAGE_BUSY
        status == 408 || status == 504 || error is RelayWaiting || error is SocketTimeoutException -> OperationError.TIMEOUT
        error is FileNotFoundException || local && error is IOException -> OperationError.STORAGE
        error is IOException -> OperationError.NETWORK
        else -> OperationError.UNKNOWN
    }
    return OperationFailure(code, status)
}

/** Publish after the business round has settled. Transport failures leave its outcome untouched. */
internal class OperationPublisher(
    private val access: (OperationJournal.() -> Unit) -> Boolean,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private fun <T> read(block: OperationJournal.() -> T): T? {
        var value: T? = null
        return if (access { value = block() }) value else null
    }

    fun direct(send: (String, JSONObject) -> JSONObject) = bestEffort {
        repeat(4) {
            val batch = read { batch() } ?: return@bestEffort
            val reply = try {
                send(PUBLISH_OPERATIONS, batch.body())
            } catch (error: DeviceStatus) {
                if (error.status in setOf(400, 404)) access { unsupported() }
                throw error
            }
            if (!batch.acknowledgedBy(reply) || !access { applyReceipt(batch, reply) }) return@bestEffort
        }
    }

    fun relay(protocol: DeviceMessages, mailbox: RelayMailbox) = bestEffort {
        val box = mailbox.config.down
        val previous = read { mail }
        if (previous != null && previous.box == box) {
            val response = mailbox.get(previous.nonce)
            if (response != null) {
                val message = protocol.open(response, previous.nonce)
                if (relayReply(box, previous.nonce, message)) mailbox.delete(previous.nonce)
                return@bestEffort
            }
            if (now() - previous.at < DELIVERY_TTL) {
                if (!previous.posted) post(mailbox, previous)
                return@bestEffort
            }
        }
        if (previous != null && !access { saveMail(null) }) return@bestEffort
        if (read { batch() } == null) return@bestEffort
        val limit = mailbox.messageBytes
        var batchLimit = 64
        while (true) {
            val batch = read { batch(batchLimit) } ?: return@bestEffort
            val request = protocol.request(PUBLISH_OPERATIONS, batch.body())
            if (request.json.size <= limit) {
                val delivery = OperationMail(box, batch, request.nonce, request.json.toString(Charsets.UTF_8), now())
                if (!access { saveMail(delivery) }) return@bestEffort
                try {
                    post(mailbox, delivery)
                    return@bestEffort
                } catch (_: EnvelopeTooLarge) {
                    if (!access { saveMail(null) }) return@bestEffort
                } catch (error: RelayStatus) {
                    if (error.status != 413) throw error
                    if (!access { saveMail(null) }) return@bestEffort
                }
            }
            if (batchLimit == 1) return@bestEffort
            batchLimit /= 2
        }
    }

    private fun post(mailbox: RelayMailbox, delivery: OperationMail) {
        mailbox.put(DeviceEnvelope.Request(delivery.wire.toByteArray(Charsets.UTF_8), delivery.nonce))
        access { if (mail?.nonce == delivery.nonce) saveMail(delivery.copy(posted = true)) }
    }

    private fun relayReply(box: String, nonce: String, message: JSONObject): Boolean {
        var matched = false
        bestEffort {
            val saved = access {
                val pending = mail ?: return@access
                if (pending.box != box || pending.nonce != nonce) return@access
                when (message.integer("status")) {
                    200L -> {
                        val reply = message.optJSONObject("body")
                        if (reply != null && runCatching { pending.batch.acknowledgedBy(reply) }.getOrDefault(false)) {
                            applyReceipt(pending.batch, reply)
                        }
                    }
                    400L, 404L -> unsupported()
                }
                saveMail(null)
                matched = true
            }
            if (!saved) matched = false
        }
        return matched
    }

    private fun OperationJournal.applyReceipt(batch: OperationBatch, reply: JSONObject) =
        acknowledge(batch, reply.integer("accepted"), reply.integer("gaps"))

    private inline fun bestEffort(block: () -> Unit) {
        try {
            block()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // Keep the queue for replay; operation publishing does not set sync status or retry counters.
        }
    }
}
