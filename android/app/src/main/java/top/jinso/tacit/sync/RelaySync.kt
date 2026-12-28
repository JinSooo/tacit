package top.jinso.tacit.sync

import top.jinso.tacit.audio.AudioPoll
import top.jinso.tacit.audio.PHONE_RELISTEN_ENABLED
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

internal const val DELIVERY_TTL = 86_400_000L
private const val REPLY_WAIT = 20_000L

/** Stored in the Keystore-protected Vault alongside the paired connection. */
internal class RelayJournal(
    private val data: JSONObject,
    private val persist: () -> Unit,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val entries = data.optJSONObject("relayJournal") ?: JSONObject()
    val active get() = data.optJSONObject("relay")?.let(RelayConfig::parse)
    val disabled get() = data.optBoolean("relayDisabled")

    data class Delivery(val nonce: String, val box: String, val op: String, val ids: List<String>, val guarded: Set<String>,
        val atomicPending: Boolean = false, val cursor: Long? = null, val legacyAudioPoll: Boolean = false)

    private fun delivery(nonce: String, entry: JSONObject) =
        Delivery(nonce, entry.getString("box"), entry.getString("op"), entry.getJSONArray("ids").strings(),
            entry.optJSONArray("guarded")?.strings()?.toSet().orEmpty(), entry.optBoolean("atomicPending"),
            entry.optLong("cursor").takeUnless { entry.isNull("cursor") },
            entry.optString("op") == "audio.sync" && !entry.optBoolean("pinsAudio"))

    fun deliveries(): List<Delivery> = entries.keys().asSequence().map { delivery(it, entries.getJSONObject(it)) }.toList()

    fun inFlight(op: String): Set<String> = deliveries().filter { it.op == op }.flatMap { it.ids }.toSet()

    /**
     * Records a direct upload skips: uploads still waiting in a mailbox, and every correction of them. A correction sent
     * directly reaches the hub before its original, and the hub answers as if the original had been deleted.
     */
    fun directUploadHolds(correctionsOf: (Set<String>) -> Set<String>): Set<String> {
        // An ambiguous atomic PUT must still allow authenticated direct ingest of the original
        // and its edits. The hub already deduplicates the immutable record ID.
        val relaying = deliveries().filter { it.op == "ingest" && !it.atomicPending }.flatMap { it.ids }.toSet()
        return if (relaying.isEmpty()) emptySet() else relaying + correctionsOf(relaying)
    }

    /** Called with the sync lock held, before making the next generation visible. */
    fun withdrawSegmentVersions(ids: Set<String>) {
        require(ids.isNotEmpty())
        for (delivery in deliveries()) {
            if (delivery.ids.any(ids::contains) || delivery.guarded.any(ids::contains) ||
                delivery.op in setOf("conversations", "sync", "audio.sync")) entries.remove(delivery.nonce)
        }
        RelayTimeline.invalidateAfterDiscard(data)
        save()
    }

    fun prune() {
        val cutoff = now() - DELIVERY_TTL
        val expired = deliveries().filter { entries.getJSONObject(it.nonce).getLong("at") <= cutoff }
        if (expired.isEmpty()) return
        expired.forEach { entries.remove(it.nonce) }
        save()
    }

    fun config(next: RelayConfig?) {
        val previous = active
        if (previous == next && !disabled) return
        // Outstanding writes may still get their replies on the retired mailbox during its grace period.
        if (previous != null && previous != next && !disabled &&
            deliveries().any { it.box == previous.down && it.ids.isNotEmpty() }) {
            val retired = data.optJSONObject("relayRetired") ?: JSONObject()
            retired.put(previous.down, previous.json())
            data.put("relayRetired", retired)
        }
        data.put("relay", next?.json())
        data.remove("relayDisabled")
        clearRound()
        save()
    }

    fun disable(config: RelayConfig) {
        if (active == config) data.put("relayDisabled", true)
        else data.optJSONObject("relayRetired")?.remove(config.down)
        save()
    }

    inline fun <T> useMailbox(config: RelayConfig, block: () -> T): T = try {
        block()
    } catch (error: RelayStatus) {
        if (error.unauthorized) disable(config)
        throw error
    }

    fun retired(): List<RelayConfig> {
        val retired = data.optJSONObject("relayRetired") ?: return emptyList()
        return retired.keys().asSequence().map { RelayConfig.parse(retired.getJSONObject(it)) }.toList()
    }

    fun track(box: String, request: DeviceEnvelope.Request, op: String, ids: List<String>, cursor: Long?, bodyHash: String? = null,
        guarded: Set<String> = emptySet(), atomic: Boolean = false) {
        entries.put(request.nonce, JSONObject().put("box", box).put("op", op).put("ids", JSONArray(ids))
            .put("guarded", guarded.takeIf { it.isNotEmpty() }?.let { JSONArray(it) })
            .put("cursor", cursor).put("bodyHash", bodyHash)
            .put("pinsAudio", true.takeIf { op == "audio.sync" })
            .put("at", now()).put("atomicPending", true.takeIf { atomic })
            .put("wire", if (atomic) null else request.json.toString(Charsets.UTF_8)))
        save()
    }

    fun unconfirmedPut(nonce: String): DeviceEnvelope.Request? =
        entries.optJSONObject(nonce)?.optionalString("wire")?.let { DeviceEnvelope.Request(it.toByteArray(), nonce) }

    fun markPosted(nonce: String) {
        entries.optJSONObject(nonce)?.let {
            it.remove("wire")
            it.remove("atomicPending")
        }
        save()
    }

    fun remove(nonce: String) {
        entries.remove(nonce)
        save()
    }

    fun delivery(box: String, nonce: String): Delivery? =
        entries.optJSONObject(nonce)?.takeIf { it.getString("box") == box }?.let { delivery(nonce, it) }

    fun complete(nonce: String, reply: JSONObject) {
        val entry = entries.getJSONObject(nonce)
        entry.remove("wire")
        entry.put("reply", reply)
        if (entry.optString("op") in setOf("sync", "audio.sync")) entry.put("audioChecked", true)
        save()
    }

    /**
     * Before 0.33 the phone could persist an authenticated reply and exit
     * before applying it. Fence those originals before opening the first export
     * or resuming a write. The normal sync path still owns erasure and ACKs.
     */
    fun recoverAudioHolds(vault: Vault, destination: SyncDestination) {
        val box = data.optJSONObject("relay")?.optString("down")?.takeIf { it.isNotBlank() } ?: return
        var changed = false
        for (nonce in entries.keys().asSequence().toList()) {
            val entry = entries.optJSONObject(nonce) ?: continue
            if (entry.optBoolean("audioChecked") || entry.optBoolean("legacy") || entry.optString("box") != box ||
                entry.optJSONArray("ids")?.length() != 0) continue
            val reply = entry.optJSONObject("reply") ?: continue
            if (runCatching { reply.integer("status") }.getOrNull() != 200L || reply.requiresMacUpdate()) continue
            // Discard only a malformed cached read, never a pending write. A new
            // poll can fetch the unacknowledged page. Storage failures must surface.
            when (entry.optString("op")) {
                "sync" -> {
                    val page = runCatching {
                        val cursor = if (entry.isNull("cursor")) 0L else entry.integer("cursor")
                        readChangePage(reply.getJSONObject("body"), cursor)
                    }.getOrNull()
                    if (page == null) entries.remove(nonce)
                    else vault.prepareAudioDeletions(destination, page.changes.filterIsInstance<RecordChange.Delete>())
                }
                "audio.sync" -> {
                    val cleanup = runCatching {
                        val request = ExplicitCleanup.parse(reply.getJSONObject("body"))
                        request.cutoff?.toEpochMilli() to request.physicalRefs
                    }.getOrNull()
                    // A previous direct attempt may have succeeded before this GET was sent.
                    if (cleanup == null) entries.remove(nonce)
                    else vault.receiveExplicitAudio(destination.hub, cleanup.first, cleanup.second, now(), AudioPoll.LEGACY)
                }
                else -> continue
            }
            entry.put("audioChecked", true)
            changed = true
        }
        if (changed) save()
    }

    fun request(box: String, op: String, cursor: Long?, bodyHash: String? = null): String? {
        val nonce = deliveries().firstOrNull {
            val entry = entries.getJSONObject(it.nonce)
            it.box == box && it.op == op && !entry.optBoolean("legacy") &&
                (if (cursor == null) entry.isNull("cursor") else entry.getLong("cursor") == cursor)
        }?.nonce ?: return null
        if (bodyHash != null && entries.getJSONObject(nonce).optionalString("bodyHash") != bodyHash) {
            remove(nonce)
            return null
        }
        return nonce
    }

    fun reply(nonce: String): JSONObject? = entries.optJSONObject(nonce)?.optJSONObject("reply")

    fun hasUnanswered(box: String, op: String): Boolean =
        deliveries().any { it.box == box && it.op == op && reply(it.nonce) == null }

    fun appliedPage(box: String, cursor: Long) {
        // Keep only pagination progress once the records have been committed to the Vault.
        val page = deliveries().asSequence().filter { it.box == box && it.op == "sync" }
            .mapNotNull { reply(it.nonce)?.optJSONObject("body") }
            .firstOrNull { it.optLong("cursor") == cursor } ?: return
        if (page.optJSONArray("changes")?.length() == 0) return
        page.put("changes", JSONArray())
        save()
    }

    fun roundTime(): Long = data.optLong("relayRoundAt").takeIf { it != 0L } ?: now().also {
        data.put("relayRoundAt", it)
        save()
    }

    fun finishRound() {
        if (!data.has("relayRoundAt") && deliveries().none { it.ids.isEmpty() }) return
        clearRound()
        save()
    }

    private fun clearRound() {
        deliveries().filter { it.ids.isEmpty() }.forEach { entries.remove(it.nonce) }
        data.remove("relayRoundAt")
    }

    private fun save() {
        val retired = data.optJSONObject("relayRetired")
        if (retired != null) {
            val outstanding = deliveries().map { it.box }.toSet()
            retired.keys().asSequence().toList().filter { it !in outstanding }.forEach { retired.remove(it) }
            if (retired.length() == 0) data.remove("relayRetired")
        }
        data.put("relayJournal", entries.takeIf { it.length() > 0 })
        persist()
    }
}

internal class RelayExchange(
    private val protocol: DeviceMessages,
    private val journal: RelayJournal,
    private val mailbox: RelayMailbox,
    private val applyReceipt: (RelayJournal.Delivery, JSONObject) -> Unit,
    private val waitMillis: Long = REPLY_WAIT,
    private val now: () -> Long = System::currentTimeMillis,
    private val canResubmit: (RelayJournal.Delivery) -> Boolean = { true },
    private val onResubmit: (RelayJournal.Delivery) -> Unit = {},
    private val onResubmitFailure: (RelayJournal.Delivery, Exception) -> Unit = { _, _ -> },
) {
    fun drain(
        allowMove: Boolean = true,
        timelineRequestIds: Set<String> = emptySet(),
        originalRequests: Set<String> = emptySet(),
        operationReplyIds: Set<String> = emptySet(),
        onTimelineReply: (String, JSONObject) -> Unit = { _, _ -> },
        projection: ((JSONObject) -> Boolean)? = null,
    ) {
        var moved: JSONObject? = null
        val notifications = mutableListOf<String>()
        val timelineReplies = mutableListOf<Pair<String, JSONObject>>()
        val retiredReceipts = mutableListOf<Pair<String, JSONObject?>>()
        mailbox.scan { nonce ->
            if (nonce in operationReplyIds || nonce in originalRequests) return@scan
            val wire = mailbox.get(nonce)
            if (wire != null) {
                val message = open(wire, nonce)
                if (allowMove && message?.optString("kind") == "relay.moved" &&
                    journal.delivery(mailbox.config.down, nonce) == null) {
                    // Apply after harvesting the rest of this mailbox's replies.
                    if (message.has("relay")) {
                        moved = message
                        notifications += nonce
                    } else mailbox.delete(nonce)
                } else if (message?.optString("kind")?.startsWith("projection.") == true) {
                    val kind = message.getString("kind")
                    val withdrawal = kind == "projection.reset" || kind == "projection.invalidate"
                    if (allowMove || withdrawal) {
                        if (projection?.invoke(message) == true) mailbox.delete(nonce)
                    } else mailbox.delete(nonce)
                } else if (message != null && nonce in timelineRequestIds) {
                    timelineReplies += nonce to message
                } else if (!allowMove && journal.delivery(mailbox.config.down, nonce) != null) {
                    // The final receipt can remove this retired box from the journal.
                    retiredReceipts += nonce to message
                } else {
                    process(nonce, message)
                    mailbox.delete(nonce)
                }
            }
        }
        moved?.let {
            // If interrupted after applying the move, the new configuration is already durable.
            journal.config(if (it.isNull("relay")) null else RelayConfig.parse(it.getJSONObject("relay")))
            notifications.forEach(mailbox::delete)
        }
        // Apply withdrawals before considering any pull replies from the same scan.
        for ((nonce, message) in timelineReplies) {
            onTimelineReply(nonce, message)
            mailbox.delete(nonce)
        }
        for ((nonce, message) in retiredReceipts) {
            process(nonce, message)
            mailbox.delete(nonce)
        }
    }

    private fun open(wire: ByteArray, nonce: String): JSONObject? =
        runCatching { protocol.open(wire, nonce) }.getOrNull()

    private fun process(nonce: String, message: JSONObject?) {
        val delivery = journal.delivery(mailbox.config.down, nonce) ?: return
        if (message == null) return // Keep waiting for an authenticated reply.
        val status = runCatching { message.integer("status") }.getOrNull() ?: return
        if (message.requiresMacUpdate()) {
            // Retire only this failed exchange. Its records still have no receipt in the Vault.
            journal.remove(nonce)
            // This is a reply to an envelope queued by our own previous installation.
            // The computer already supports the new protocol, so the next send can proceed.
            if (status == 426L && message.optJSONObject("body")?.optString("error") == "phone_update_required") return
            throw DeviceStatus(426, delivery.op)
        }
        if (status in 500..599 || delivery.ids.isNotEmpty()) {
            try {
                val receipt = when {
                    delivery.ids.isEmpty() -> null
                    status == 200L -> message.getJSONObject("body")
                    delivery.op == "ingest" && delivery.ids.size == 1 -> singleIngestRefusal(status, message)
                    else -> null
                }
                if (receipt != null) applyReceipt(delivery, receipt)
            } finally {
                journal.remove(nonce)
            }
        } else {
            // A mailbox DELETE can fail after complete() has persisted this authenticated
            // reply. Bind the phone cutoff and protect withdrawn uploads before either step.
            if (status == 200L && (delivery.op == "audio.sync" || delivery.op == "sync")) {
                val body = message.getJSONObject("body")
                if (delivery.op == "audio.sync" || body.optJSONArray("changes")?.length()?.let { it > 0 } == true) {
                    applyReceipt(delivery, body)
                }
            }
            // Store vocabulary in its own cache, never with the replayable relay reply.
            if (delivery.op == "conversations" && status == 200L) {
                val body = message.getJSONObject("body")
                if (body.has("known_terms")) {
                    applyReceipt(delivery, body)
                    body.remove("known_terms")
                }
            }
            journal.complete(nonce, message)
        }
    }

    suspend fun send(op: String, body: JSONObject = JSONObject()): JSONObject {
        val cursor = body.optLong("cursor").takeIf { body.has("cursor") }
        val box = mailbox.config.down
        if (op == "sync.ack" && cursor != null) journal.appliedPage(box, cursor)
        // A resumed round may be sending the next participant, a new cleanup or an edited summary.
        // Reuse a write or receipt only for the same payload. Reads retain their pagination semantics.
        val bodyHash = when (op) {
            "conversations.put", "conversation.relisten.set", "conversation.alias.set", "audio.sync.ack", "sync.ack" ->
                MessageDigest.getInstance("SHA-256").digest(body.toString().toByteArray(Charsets.UTF_8)).base64url()
            else -> null
        }
        val id = journal.request(box, op, cursor, bodyHash) ?: run {
            if (journal.hasUnanswered(box, op)) throw RelayWaiting()
            submit(protocol.request(op, body), op, emptyList(), cursor, bodyHash)
        }
        val existing = journal.reply(id)
        if (existing != null) return protocol.response(op, existing)
        journal.unconfirmedPut(id)?.let { post(it, fresh = false) }
        val message = receive(id)
        return protocol.response(op, message)
    }

    // Projection and original reads must never enter the persistent delivery journal.
    suspend fun sendTransient(
        op: String, body: JSONObject, originals: MutableSet<String>, cancellable: Boolean = false,
        replyWaitMillis: Long = waitMillis,
    ): JSONObject {
        val request = protocol.request(op, body)
        originals.add(request.nonce)
        try {
            if (cancellable) awaitBlockingHttp { mailbox.put(request) } else mailbox.put(request)
            val wire = mailbox.await(request.nonce, now() + replyWaitMillis, now) ?: throw RelayWaiting()
            val message = protocol.open(wire, request.nonce)
            if (cancellable) awaitBlockingHttp { mailbox.delete(request.nonce) } else mailbox.delete(request.nonce)
            return protocol.response(op, message)
        } finally {
            originals.remove(request.nonce)
        }
    }

    suspend fun resumeWrites() {
        for (delivery in journal.deliveries().filter { it.box == mailbox.config.down && it.ids.isNotEmpty() }) {
            val request = journal.unconfirmedPut(delivery.nonce) ?: continue
            if (!canResubmit(delivery)) {
                journal.markPosted(delivery.nonce)
                continue
            }
            onResubmit(delivery)
            try {
                post(request, fresh = false)
                protocol.response(delivery.op, receive(delivery.nonce))
            } catch (error: Exception) {
                onResubmitFailure(delivery, error)
                throw error
            }
        }
    }

    suspend fun sendWrite(op: String, request: DeviceEnvelope.Request, ids: List<String>, guarded: Set<String> = emptySet()): JSONObject {
        val id = submit(request, op, ids, null, guarded = guarded)
        return protocol.response(op, receive(id))
    }

    private fun submit(request: DeviceEnvelope.Request, op: String, ids: List<String>, cursor: Long?, bodyHash: String? = null,
        guarded: Set<String> = emptySet()): String {
        if (request.json.size > mailbox.messageBytes) throw EnvelopeTooLarge()
        // Record the nonce first so a crash or an ambiguous HTTP failure cannot cause immediate duplicate uploads.
        journal.track(mailbox.config.down, request, op, ids, cursor, bodyHash, guarded)
        post(request, fresh = true)
        return request.nonce
    }

    private fun post(request: DeviceEnvelope.Request, fresh: Boolean) {
        try {
            mailbox.put(request)
            journal.markPosted(request.nonce)
        } catch (error: RelayStatus) {
            // An earlier attempt may have reached the mailbox even if a repeat is rejected.
            if (fresh && (error.status < 500 || error.status == 507)) journal.remove(request.nonce)
            if (error.status == 413) throw EnvelopeTooLarge()
            throw error
        }
    }

    private suspend fun receive(id: String): JSONObject {
        val wire = mailbox.await(id, now() + waitMillis, now) ?: throw RelayWaiting()
        val message = open(wire, id)
        process(id, message)
        mailbox.delete(id)
        return message ?: throw RelayWaiting()
    }
}

internal data class RelayUpload(val request: DeviceEnvelope.Request, val count: Int)

internal fun relayUpload(
    protocol: DeviceMessages, batch: List<Pair<String, JSONObject>>, limit: Int,
    attach: ((List<Pair<String, JSONObject>>, JSONObject) -> Unit)? = null,
): RelayUpload? {
    require(batch.isNotEmpty())
    var count = batch.size
    while (true) {
        val body = JSONObject().put("records", JSONArray(batch.take(count).map { it.second }))
        val request = protocol.request("ingest", body)
        if (request.json.size <= limit) {
            attach?.invoke(batch.take(count),body)
            val traced = if (body.has("operation_context") || body.has("operation_contexts")) protocol.request("ingest",body) else request
            return RelayUpload(if (traced.json.size <= limit) traced else request, count)
        }
        if (count == 1) return null
        count = (count + 1) / 2
    }
}
