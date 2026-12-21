package top.jinso.tacit.sync

import org.bouncycastle.crypto.AsymmetricCipherKeyPair
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.TextSyncEntry
import top.jinso.tacit.data.TextSyncOutbox
import top.jinso.tacit.data.TextSyncRecord
import top.jinso.tacit.data.TextSyncState

private const val GRANT_MILLIS = 7 * 24 * 60 * 60 * 1000L
private const val CLOCK_WINDOW_MILLIS = 10 * 60_000L
private val desktopDevice = Regex("(mac|(?:mac|win)-[a-z2-7]{8})")

internal data class TextSyncPeer(val device: String, val box: String, val key: String)

internal data class TextSyncGrant(val epoch: Long, val generation: String, val expires: Long, val peers: List<TextSyncPeer>) {
    companion object {
        fun open(
            reply: JSONObject, config: RelayConfig, device: String, keys: AsymmetricCipherKeyPair,
            hubKey: String, now: Long, epochFloor: Long, previousGeneration: String?,
        ): TextSyncGrant {
            val epoch = reply.integer("epoch")
            val generation = reply.getString("generation").also { it.decode64(16) }
            require(reply.getJSONArray("messages").length() == 0)
            require(epoch > 0 && (epoch > epochFloor || epoch == epochFloor && generation == previousGeneration))
            val body = JSONObject(DeviceEnvelope.open(reply.getJSONObject("grant"),
                DeviceEnvelope.RESPONSE_INFO, generation, keys, hubKey))
            require(body.getString("kind") == "sync.grant" && body.getString("space") == config.space &&
                body.integer("epoch") == epoch && body.getString("generation") == generation &&
                body.getString("device") == device && body.getString("box") == config.down)
            val expires = body.integer("expires")
            require(expires > now && expires - now <= GRANT_MILLIS + CLOCK_WINDOW_MILLIS)
            val peers = body.getJSONArray("peers").objects().map {
                TextSyncPeer(it.getString("device").also { id -> require(desktopDevice.matches(id)) },
                    it.getString("box").also { box -> box.decode64(16); require(box != config.down && box != config.up) },
                    it.getString("key").also { key -> key.decode64(32) })
            }
            require(peers.map { it.box }.toSet().size == peers.size &&
                peers.map { it.device }.toSet().size == peers.size)
            // A verified grant can be too early on this clock. Never use it until it fits.
            if (expires - now > GRANT_MILLIS) throw RelayWaiting()
            return TextSyncGrant(epoch, generation, expires, peers)
        }
    }
}

internal fun textSyncPacket(
    config: RelayConfig, grant: TextSyncGrant, slot: String, rev: Long, deleted: Boolean,
    record: JSONObject, sender: AsymmetricCipherKeyPair, up: DeviceEnvelope.Request?,
): JSONObject {
    check((rev == 1L && !deleted) == (up != null))
    val copies = grant.peers.map { peer ->
        val body = JSONObject().put("kind", "sync.text").put("space", config.space)
            .put("generation", grant.generation).put("from", config.down).put("to", peer.box)
            .put("slot", slot).put("rev", rev).put("deleted", deleted).put("record", record)
        JSONObject().put("to", peer.box).put("envelope", DeviceEnvelope.sealResponse(body, slot, peer.key, sender))
    }
    val packet = JSONObject().put("generation", grant.generation).put("slot", slot)
        .put("rev", rev).put("deleted", deleted).put("copies", JSONArray(copies))
    if (up != null) packet.put("up", JSONObject().put("id", up.nonce)
        .put("envelope", JSONObject(up.json.toString(Charsets.UTF_8))))
    if (packet.toString().toByteArray(Charsets.UTF_8).size > DEFAULT_MESSAGE_BYTES) throw EnvelopeTooLarge()
    return packet
}

internal fun TextSyncState.up(): DeviceEnvelope.Request? = packet?.optJSONObject("up")?.let {
    DeviceEnvelope.Request(it.getJSONObject("envelope").toString().toByteArray(Charsets.UTF_8),
        it.getString("id").also { nonce -> nonce.decode64(16) })
}

/** An ambiguous unguarded first PUT must never be replayed after opting out of distillation. */
internal fun TextSyncEntry.needsWithdrawal(current: TextSyncRecord?, now: Long): Boolean = state != null &&
    (withdraw || current == null || state.deleted || (state.rev == 1L && state.packet != null &&
        (!state.guarded && current.guarded || now - state.attemptedAt >= DELIVERY_TTL)))

internal class TextSyncPublisher(
    private val data: JSONObject,
    private val destination: SyncDestination,
    private val outbox: TextSyncOutbox,
    private val persist: () -> Unit,
    private val keys: AsymmetricCipherKeyPair,
    private val protocol: DeviceMessages,
    private val mailbox: RelayMailbox,
    private val journal: RelayJournal,
    private val attachContexts: (List<Pair<String, JSONObject>>, JSONObject) -> Unit,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val config get() = mailbox.config

    fun run(
        offline: Boolean, captureUnlocked: () -> Boolean, disconnect: Boolean = false, writesDue: Boolean = true,
    ): Boolean {
        val entries = outbox.entries(all = disconnect)
        if (entries.isEmpty() && (disconnect || data.has("textSyncSince"))) return true
        return try {
            deliver(entries, offline, captureUnlocked, disconnect, writesDue)
        } catch (error: RelayStatus) {
            if (!error.unauthorized) throw error
            revoke()
            true
        }
    }

    private fun deliver(
        entries: List<TextSyncEntry>, offline: Boolean, captureUnlocked: () -> Boolean, disconnect: Boolean, writesDue: Boolean,
    ): Boolean {
        val canPublish = !disconnect && captureUnlocked()
        // Eligibility is evaluated again against the Vault just before each request.
        val drafts = entries.mapNotNull { entry ->
            val current = if (!disconnect && !entry.withdraw && (canPublish || entry.state != null))
                outbox.record(entry) else null
            if (entry.state == null && (entry.withdraw || current == null)) {
                if (entry.withdraw || canPublish) outbox.remove(entry.root)
                return@mapNotNull null
            }
            // The temporary shadow in the Vault hides prepared audio. Only committed deletions
            // (or explicit privacy/deletion requests) become terminal while a cut is locked.
            val deleted = disconnect || (entry.needsWithdrawal(current, now()) && (canPublish || entry.withdraw || entry.state?.deleted == true))
            val changed = current != null && (entry.state?.version != current.version || entry.state?.packet != null)
            when {
                deleted -> entry to null
                writesDue && canPublish && changed && (offline || entry.state != null) -> entry to current
                canPublish && !changed && current != null -> {
                    entry.state?.let { outbox.finish(entry, it, current) }
                    null
                }
                else -> null
            }
        }
        // A signed grant, scoped to this space and pairing, is enough to withdraw while normal GET/PUT
        // traffic is in cooldown. The relay checks the generation and sender again on every write.
        var grant = cachedGrant()
        val withdrawals = drafts.filter { it.second == null }
        if (withdrawals.isNotEmpty() && grant == null) grant = refreshGrant()
        var failure: Exception? = null
        for ((entry, _) in withdrawals) {
            val authorized = checkNotNull(grant)
            if (entry.state?.generation != authorized.generation) continue
            try {
                if (!send(entry, null, authorized)) {
                    grant = cachedGrant() ?: throw RelayWaiting()
                    if (grant.generation == authorized.generation) failure = RelayWaiting()
                }
            } catch (error: Exception) {
                if (error is kotlinx.coroutines.CancellationException || error is RelayStatus && error.unauthorized) throw error
                if (error is RelayStatus && error.status == 409) grant = cachedGrant() ?: throw error
                failure = error
            }
        }
        failure?.let { throw it }
        if (disconnect) return true

        val writes = drafts.filter { it.second != null }
        if (writes.isEmpty() && (data.has("textSyncSince") || !writesDue)) return true
        // Authenticate the current recipient list before sealing new copies.
        val authorized = refreshGrant()
        if (authorized.peers.isEmpty()) {
            // These were never sent, and future desktop grants must not backfill them.
            writes.forEach { outbox.remove(it.first.root) }
            return true
        }
        var stable = true
        for ((entry, record) in writes.take(12)) {
            if (!captureUnlocked()) return false
            if (entry.state != null && entry.state.generation != authorized.generation) continue
            try {
                stable = send(entry, checkNotNull(record), authorized, captureUnlocked) && stable
            } catch (_: EnvelopeTooLarge) {
                if (entry.state == null) outbox.remove(entry.root)
                else send(entry, null, authorized)
            }
        }
        return stable && writes.size <= 12
    }

    private fun send(
        entry: TextSyncEntry, record: TextSyncRecord?, grant: TextSyncGrant, unlocked: () -> Boolean = { true },
    ): Boolean {
        val previous = entry.state
        val version = record?.version.orEmpty()
        val repeat = previous?.takeIf { it.version == version && it.packet != null }
        val next = repeat ?: run {
            val rev = (previous?.rev ?: 0L) + 1
            val up = if (rev == 1L && record != null) {
                val batch = listOf(entry.root to record.up)
                val body = JSONObject().put("records", JSONArray(listOf(record.up)))
                attachContexts(batch, body)
                protocol.request("ingest", body)
            } else null
            val packet = textSyncPacket(config, grant, entry.slot, rev, record == null,
                record?.text ?: JSONObject().put("id", entry.root), keys, up)
            TextSyncState(grant.generation, rev, version, packet, record?.guarded == true, now())
        }
        if (!unlocked() || grant.expires <= now() || !outbox.prepare(entry, next, record)) return false
        val up = next.up()
        if (up != null && journal.delivery(config.down, up.nonce) == null) {
            journal.track(config.down, up, "ingest", listOf(entry.root), null,
                guarded = if (next.guarded) setOf(entry.root) else emptySet(), atomic = true)
        }
        // A local delete or edit can win while the ciphertext and journal are being saved.
        if (record != null) {
            val snapshot = outbox.record(entry.copy(state = next))
            if (!unlocked() || snapshot?.text?.toString() != record.text.toString() ||
                snapshot.up.toString() != record.up.toString()) return false
        }
        try {
            mailbox.publishSync(checkNotNull(next.packet), next.deleted)
        } catch (error: RelayStatus) {
            if (error.status == 409) {
                // A changed generation purges the old slots. A rejected replacement in the same generation
                // may mean the initial PUT never arrived. Publish a terminal fence on the next pass.
                val current = refreshGrant()
                if (current.generation != grant.generation) return false
                if (!next.deleted) outbox.withdraw(entry.root)
            }
            if (error.status == 413 && up == null && !next.deleted) outbox.withdraw(entry.root)
            if (up != null && repeat == null && (error.status in 400..499 || error.status == 507)) {
                journal.remove(up.nonce)
                if (error.status !in setOf(401, 403, 409)) outbox.remove(entry.root)
            }
            throw error
        }
        if (up != null && journal.delivery(config.down, up.nonce) != null) journal.markPosted(up.nonce)
        if (next.deleted) {
            outbox.remove(entry.root)
            return true
        }
        return outbox.finish(entry, next.copy(packet = null), record)
    }

    private fun cachedGrant(): TextSyncGrant? = data.optJSONObject("textSyncGrant")?.let {
        runCatching { open(it) }.getOrNull()
    }

    private fun open(reply: JSONObject): TextSyncGrant = TextSyncGrant.open(reply, config, destination.device, keys,
        data.getString("hubKey"), now(), data.optLong("textSyncEpoch"), data.optionalString("textSyncGeneration"))

    private fun refreshGrant(): TextSyncGrant {
        val reply = mailbox.syncGrant()
        val old = cachedGrant()
        val grant = try {
            open(reply).also {
                if (old?.generation == it.generation) require(old.peers.toSet() == it.peers.toSet())
            }
        } catch (error: RelayWaiting) {
            // Clock skew does not revoke consent. Keep the outbox for the next sync round.
            throw error
        } catch (error: Exception) {
            revoke()
            throw error
        }
        val generation = data.optionalString("textSyncGeneration")
        if (generation != null && generation != grant.generation) outbox.clear(attemptedOnly = true)
        data.put("textSyncSpace", config.space).put("textSyncEpoch", grant.epoch)
            .put("textSyncGeneration", grant.generation).put("textSyncGrant", reply)
        if (!data.has("textSyncSince")) data.put("textSyncSince", now())
        persist()
        return grant
    }

    private fun revoke() {
        outbox.clear()
        data.remove("textSyncGrant")
        data.remove("textSyncSince")
        persist()
    }
}
