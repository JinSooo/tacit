package top.jinso.tacit.sync

import org.json.JSONObject
import top.jinso.tacit.data.OperationBatch
import top.jinso.tacit.data.RECENT_OPERATION_RETENTION
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault

internal const val OPERATION_CAPABILITIES = "operations.capabilities"
private const val RECHECK_CAPABILITY = 60 * 60_000L

internal interface RecentOperationOutbox {
    fun batch(limit: Int): OperationBatch?
    fun mail(): RecentOperationMail?
    fun save(mail: RecentOperationMail): Boolean
    fun receive(nonce: String?, batch: OperationBatch?): Boolean
}

internal fun Vault.recentOperationOutbox(destination: SyncDestination, now: () -> Long): RecentOperationOutbox =
    object : RecentOperationOutbox {
        override fun batch(limit: Int) = withRecentOperationDelivery(destination) { batch(it, now(), limit) }
        override fun mail() = withRecentOperationDelivery(destination) { relay(it)?.let(RecentOperationMail::read) }
        override fun save(mail: RecentOperationMail) = withRecentOperationDelivery(destination) {
            saveRelay(it, mail.json(), mail.expiresAt)
        } != null
        override fun receive(nonce: String?, batch: OperationBatch?) = withRecentOperationDelivery(destination) { scope ->
            if (nonce != null && relay(scope)?.optString("nonce") != nonce) return@withRecentOperationDelivery false
            if (batch != null) acknowledge(scope, batch)
            if (nonce != null) saveRelay(scope, null)
            true
        } == true
    }

internal data class RecentOperationMail(
    val box: String, val nonce: String, val wire: String, val expiresAt: Long,
    val batch: OperationBatch?, val posted: Boolean = false,
) {
    val operation get() = if (batch == null) OPERATION_CAPABILITIES else PUBLISH_OPERATIONS
    fun json() = JSONObject().put("box", box).put("nonce", nonce).put("wire", wire)
        .put("expiresAt", expiresAt).put("batch", batch?.body()).put("posted", posted)

    companion object {
        fun read(value: JSONObject) = RecentOperationMail(value.getString("box"), value.getString("nonce"),
            value.getString("wire"), value.getLong("expiresAt"), value.optJSONObject("batch")?.let(OperationBatch::read),
            value.getBoolean("posted"))
    }
}

/** Recent events always use a separate batch, gated by a capability from the same authenticated pairing. */
internal class RecentOperationPublisher(private val now: () -> Long = System::currentTimeMillis) {
    private data class Capability(val destination: SyncDestination, val supported: Boolean, val expiresAt: Long)
    private var capability: Capability? = null

    private fun support(destination: SyncDestination) =
        capability?.takeIf { it.destination == destination && now() < it.expiresAt }?.supported

    private fun remember(destination: SyncDestination, supported: Boolean) {
        capability = Capability(destination, supported, now() + RECHECK_CAPABILITY)
    }

    fun direct(destination: SyncDestination, outbox: RecentOperationOutbox, send: (String, JSONObject) -> JSONObject) {
        var batch = outbox.batch(64) ?: return
        val supports = support(destination) ?: try {
            supportsRecentOperations(send(OPERATION_CAPABILITIES, JSONObject())).also { remember(destination, it) }
        } catch (error: DeviceStatus) {
            if (error.status in setOf(400, 404)) remember(destination, false)
            throw error
        }
        if (!supports) return
        repeat(4) {
            val reply = try {
                send(PUBLISH_OPERATIONS, batch.body())
            } catch (error: DeviceStatus) {
                if (error.status in setOf(400, 404)) remember(destination, false)
                throw error
            }
            if (!batch.acknowledgedBy(reply) || !outbox.receive(null, batch)) return
            batch = outbox.batch(64) ?: return
        }
    }

    fun relay(destination: SyncDestination, outbox: RecentOperationOutbox, protocol: DeviceMessages, mailbox: RelayMailbox) {
        var pending = outbox.mail()
        val box = mailbox.config.down
        if (pending != null && (pending.box != box || pending.expiresAt <= now())) {
            if (!outbox.receive(pending.nonce, null)) return
            pending = null
        }
        if (pending != null) {
            val response = mailbox.get(pending.nonce)
            if (response == null) {
                if (!pending.posted) post(mailbox, outbox, pending)
                return
            }
            val message = protocol.open(response, pending.nonce)
            val status = message.integer("status")
            val body = message.optJSONObject("body")
            val sent = pending.batch
            val confirmed = sent?.takeIf { status == 200L && body != null &&
                runCatching { it.acknowledgedBy(body) }.getOrDefault(false) }
            if (!outbox.receive(pending.nonce, confirmed)) return
            when {
                status in setOf(400L, 404L) -> remember(destination, false)
                sent == null && status == 200L && body != null -> remember(destination, supportsRecentOperations(body))
            }
            mailbox.delete(pending.nonce)
        }

        var limit = 64
        val batch = outbox.batch(limit) ?: return
        when (support(destination)) {
            false -> return
            null -> {
                val request = protocol.request(OPERATION_CAPABILITIES, JSONObject())
                enqueue(mailbox, outbox, request, null)
            }
            true -> {
                var next = batch
                val bytes = mailbox.messageBytes
                while (true) {
                    val request = protocol.request(PUBLISH_OPERATIONS, next.body())
                    if (request.json.size <= bytes && enqueue(mailbox, outbox, request, next)) return
                    if (limit == 1) return
                    limit /= 2
                    next = outbox.batch(limit) ?: return
                }
            }
        }
    }

    private fun enqueue(
        mailbox: RelayMailbox, outbox: RecentOperationOutbox, request: DeviceEnvelope.Request, batch: OperationBatch?,
    ): Boolean {
        val expiresAt = minOf(now() + DELIVERY_TTL,
            batch?.events?.minOf { it.getLong("at_ms") + RECENT_OPERATION_RETENTION } ?: Long.MAX_VALUE)
        if (expiresAt <= now()) return true
        val mail = RecentOperationMail(mailbox.config.down, request.nonce, request.json.toString(Charsets.UTF_8), expiresAt, batch)
        if (!outbox.save(mail)) return true
        return post(mailbox, outbox, mail)
    }

    private fun post(mailbox: RelayMailbox, outbox: RecentOperationOutbox, mail: RecentOperationMail): Boolean {
        try {
            mailbox.put(DeviceEnvelope.Request(mail.wire.toByteArray(Charsets.UTF_8), mail.nonce))
        } catch (error: Exception) {
            if (error !is EnvelopeTooLarge && (error !is RelayStatus || error.status != 413)) throw error
            outbox.receive(mail.nonce, null)
            return false
        }
        outbox.save(mail.copy(posted = true))
        return true
    }
}

internal fun supportsRecentOperations(reply: JSONObject) =
    runCatching { reply.integer("recent_events") == 1L }.getOrDefault(false)
