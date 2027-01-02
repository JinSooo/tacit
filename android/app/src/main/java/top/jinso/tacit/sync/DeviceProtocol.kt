package top.jinso.tacit.sync

import top.jinso.tacit.audio.Voiceprint
import top.jinso.tacit.audio.voiceprint

import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.requireLong
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.data.RECORD_TOO_LARGE
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.R
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.URI
import java.security.MessageDigest
import java.time.Instant
import org.bouncycastle.crypto.AsymmetricCipherKeyPair

internal fun JSONObject.integer(key: String): Long = requireLong(key)

internal fun JSONArray.strings(): List<String> = (0 until length()).map { get(it) as String }

internal class InviteExpired : Exception()
/** Admin invites connect another computer. The computer refuses a phone that uses one. */
internal class InviteForComputer : Exception()
/** [incomplete]: the time budget ran out before every way to reach the Mac was tried, so it is not a real miss. */
internal class MacUnavailable(val networkMismatch: Boolean, val incomplete: Boolean = false) : IOException()
internal class DeviceRemoved : Exception()
internal class DeviceStatus(val status: Int, val operation: String) : IOException()
internal class OrganizeTimelineUnavailable : Exception()
internal const val ORGANIZE_TIMELINE_OP = "timeline.organize-now"
internal const val ORGANIZE_STATUS_OP = "timeline.organize-status"
internal const val WECHAT_CHAT_MATCH_OP = "wechat.forward.match"
internal class EnvelopeTooLarge : Exception()

internal data class Invitation(
    val hubId: String, val macName: String, val publicKey: String, val code: String,
    val addresses: List<String>, val expiresAt: Instant, val relay: RelayConfig? = null,
) {
    companion object {
        fun parse(input: String, now: Instant = Instant.now()): Invitation {
            val uri = URI(input.trim())
            require(uri.scheme == "tacit" && uri.rawAuthority == "pair" && uri.rawPath.isEmpty() && uri.rawFragment == null)
            val query = requireNotNull(uri.rawQuery)
            require(query.startsWith("d=") && query.length <= 16_384)
            val json = JSONObject(query.drop(2).decode64().toString(Charsets.UTF_8))
            require(json.integer("v") == 1L)
            val hubId = json.getString("hub_id")
            val pk = json.getString("pk")
            require(hubIdPattern.matches(hubId) && hubId == hubIdForKey(pk.decode64(32)))
            val code = json.getString("code").also { it.decode64(16) }
            val expires = Instant.parse(json.getString("expires_at"))
            if (!expires.isAfter(now)) throw InviteExpired()
            if (json.optString("role") == "admin") throw InviteForComputer()
            return Invitation(hubId, json.getString("name").also { require(it.isNotBlank()) }, pk, code,
                json.getJSONArray("addrs").strings().mapNotNull { runCatching { macOrigin(it) }.getOrNull() }.distinct(), expires,
                json.optJSONObject("relay")?.let(RelayConfig::parse))
        }
    }
}

private fun hubIdForKey(pk: ByteArray): String = buildString {
    val alphabet = "abcdefghijklmnopqrstuvwxyz234567"
    var bits = 0
    var remaining = 0
    for (byte in MessageDigest.getInstance("SHA-256").digest(pk).take(16)) {
        bits = (bits shl 8) or (byte.toInt() and 255)
        remaining += 8
        while (remaining >= 5) {
            remaining -= 5
            append(alphabet[(bits shr remaining) and 31])
        }
    }
    if (remaining > 0) append(alphabet[(bits shl (5 - remaining)) and 31])
}

internal fun macOrigin(input: String): String {
    val value = input.trim()
    val uri = URI(if ("://" in value) value else "http://$value")
    require(uri.scheme in setOf("http", "https") && uri.host != null && uri.rawUserInfo == null &&
        uri.rawPath in setOf("", "/") && uri.rawQuery == null && uri.rawFragment == null &&
        (uri.port == -1 || uri.port in 1..65535))
    return "${uri.scheme}://${uri.rawAuthority}"
}

internal data class DeviceHttpReply(
    val status: Int, val body: ByteArray = byteArrayOf(), val retryAfter: String? = null,
)
internal fun deviceHttp(
    origin: String, payload: ByteArray?, timeout: Int = if (payload == null) 2_500 else 20_000,
    deadline: (() -> Int)? = null,
): DeviceHttpReply {
    fun remaining(): Int? = deadline?.invoke()?.also { if (it <= 0) throw SocketTimeoutException() }
    val path = if (payload == null) "/v1/device/hello" else "/v1/device"
    val connection = URI(macOrigin(origin) + path).toURL().openConnection(Proxy.NO_PROXY) as HttpURLConnection
    try {
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        val remaining = remaining()
        connection.connectTimeout = remaining ?: minOf(2_500, timeout)
        connection.readTimeout = remaining ?: timeout
        if (payload != null) {
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setFixedLengthStreamingMode(payload.size)
            connection.outputStream.use {
                remaining()
                it.write(payload)
            }
        }
        remaining()
        val status = connection.responseCode
        if (status != 200) return DeviceHttpReply(status)
        val limit = if (payload == null) 4096 else 24 * 1024 * 1024
        val bytes = connection.inputStream.use { stream ->
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                remaining()
                val count = stream.read(buffer)
                if (count < 0) break
                if (output.size() + count > limit) throw EnvelopeTooLarge()
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        }
        return DeviceHttpReply(status, bytes)
    } finally { connection.disconnect() }
}

internal fun matchesHub(origin: String, hubId: String, timeout: Int = 2_500): Boolean = runCatching {
    val reply = deviceHttp(origin, null, timeout)
    if (reply.status != 200) return false
    val json = JSONObject(reply.body.toString(Charsets.UTF_8))
    json.integer("v") == 1L && json.getString("hub_id") == hubId
}.getOrDefault(false)

internal class DeviceClient(
    private val hub: String,
    private val keys: AsymmetricCipherKeyPair,
    private val post: (ByteArray) -> DeviceHttpReply,
    private val device: String? = null,
) {
    private var removed = false
    private val protocol = DeviceMessages(hub, keys, device)
    fun timelineSender(cancellable: Boolean): TimelineRequest =
        if (cancellable) { op, body -> awaitBlockingHttp { send(op, body) } } else ::send

    fun send(op: String, body: JSONObject = JSONObject()): JSONObject {
        if (removed) throw DeviceRemoved()
        var request = protocol.request(op, body)
        if (request.json.size > MAX_ENVELOPE && op == "ingest" && (body.has("operation_context") || body.has("operation_contexts"))) {
            val records = JSONObject(body.toString()).apply { remove("operation_context"); remove("operation_contexts") }
            request = protocol.request(op, records)
        }
        if (request.json.size > MAX_ENVELOPE) throw EnvelopeTooLarge()
        val reply = post(request.json)
        // A drive denial retires a user's enrollment. A proxy or captive
        // portal must not be able to do that with an unsigned HTTP error.
        if (op == "backup.transfer" && reply.status != 200) throw IOException("Unconfirmed device response")
        if (reply.status == 401 && device != null) {
            removed = true
            throw DeviceRemoved()
        }
        if (reply.status != 200) {
            // A captive portal or proxy can reply before the Mac does. Only the encrypted reply
            // below can say that a grant, a shared record or its version is gone.
            val unconfirmed = when (op) {
                // Keep the safety stop for rate-limited deletes, including a plain HTTP 429.
                "shared.write" -> reply.status in 400..499 && reply.status != 429
                "relay" -> reply.status == 400 || reply.status == 404
                "projection.pull", "projection.ack", "records.get", "history.shared" -> reply.status == 403
                else -> false
            }
            if (unconfirmed) throw IOException("Unconfirmed device response")
            throw DeviceStatus(reply.status, op)
        }
        return protocol.response(op, protocol.open(reply.body, request.nonce))
    }

    fun pair(invite: Invitation, phoneName: String): String = pairDevice(invite, keys, phoneName, ::send).id
}

// An authenticated old Mac rejects unknown operations before dispatch. Never retry a write unversioned.
internal fun JSONObject.requiresMacUpdate(): Boolean =
    optInt("status") == 426 || (optInt("status") == 400 && !has("phone_sync") &&
        optJSONObject("body")?.optString("error") in setOf("设备操作无效", "配对信封只允许 pair"))

internal class DeviceMessages(
    private val hub: String,
    private val keys: AsymmetricCipherKeyPair,
    private val device: String? = null,
) {
    fun request(op: String, body: JSONObject) = DeviceEnvelope.request(device, hub, keys, "phone/1/$op", body)

    // These two messages may outlive the pairing, so even a previous Mac must be able to finish them.
    fun handover(op: String, body: JSONObject): DeviceEnvelope.Request {
        require(op == "delete" || op == "leave")
        return DeviceEnvelope.request(device, hub, keys, op, body)
    }

    fun open(wire: ByteArray, nonce: String) = JSONObject(DeviceEnvelope.open(
        JSONObject(wire.toString(Charsets.UTF_8)), DeviceEnvelope.RESPONSE_INFO, nonce, keys, hub))

    fun response(op: String, message: JSONObject): JSONObject {
        val status = message.integer("status")
        require(status in 100..599)
        if (message.requiresMacUpdate()) throw DeviceStatus(426, op)
        if (status == 401L && device != null) throw DeviceRemoved()
        if (op == ORGANIZE_TIMELINE_OP && status in setOf(400L, 403L, 404L)) throw OrganizeTimelineUnavailable()
        if (op == "ingest") singleIngestRefusal(status, message)?.let { return it }
        if (op == "conversation.alias.set" && status == 409L) return message.getJSONObject("body").put("conflict", true)
        if (op == "conversation.relisten.set" && status == 409L) {
            message.getJSONObject("body").takeIf { it.has("current_revision_id") }?.let { return it }
        }
        if (status != 200L && !(op == ORGANIZE_TIMELINE_OP && status == 202L)) throw DeviceStatus(status.toInt(), op)
        return message.getJSONObject("body")
    }
}

internal fun singleIngestRefusal(status: Long, message: JSONObject): JSONObject? {
    if (status != 400L && status != 403L && status != 409L) return null
    return message.optJSONObject("body")?.takeIf { it.optJSONArray("rejected")?.length() == 1 }
}

/**
 * [initialVoiceprint] is the one-time "me" seed of an authenticated Android pairing receipt. A missing field (older
 * hub), null and an unusable value all mean no seed, and all end the phone's one chance (§6.4).
 */
internal data class PairedDevice(
    val id: String, val relay: RelayConfig?, val initialVoiceprint: Voiceprint? = null, val role: String? = null,
)

internal data class PairingContinuity(val proof: JSONObject?, val replaceStoredKey: Boolean)

internal fun pairingContinuity(
    invite: Invitation, newPublic: String, stored: Pair<String, String>?,
    restore: (String, String) -> AsymmetricCipherKeyPair,
): PairingContinuity {
    val previous = stored?.let { (public, wrapped) -> runCatching { restore(public, wrapped) }.getOrNull() }
    val proof = previous?.let { DeviceEnvelope.audioContinuity(invite, it, newPublic) }
    // The first pairing key belongs to this hub. A failed unwrap only rules out a proof for
    // this invitation, not a later retry after the Keystore becomes available.
    return PairingContinuity(proof, replaceStoredKey = stored == null)
}

internal fun pairDevice(
    invite: Invitation,
    keys: AsymmetricCipherKeyPair,
    phoneName: String,
    send: (String, JSONObject) -> JSONObject,
    continuity: JSONObject? = null,
): PairedDevice {
    if (!invite.expiresAt.isAfter(Instant.now())) throw InviteExpired()
    return pairedDevice(invite, send("pair", pairBody(invite, keys, phoneName, continuity)))
}

internal fun pairBody(invite: Invitation, keys: AsymmetricCipherKeyPair, phoneName: String, continuity: JSONObject? = null): JSONObject =
    JSONObject().put("code", invite.code).put("device_pk", DeviceEnvelope.public(keys).base64url())
        .put("name", phoneName).put("platform", "android").put("audio_continuity", continuity)

internal fun pairedDevice(invite: Invitation, response: JSONObject): PairedDevice {
    require(response.getString("hub_id") == invite.hubId)
    val id = response.getString("device_id").also { require(Ids.androidDevice.matches(it)) }
    val seed = (response.opt("initial_voiceprint") as? JSONObject)?.let { runCatching { it.voiceprint() }.getOrNull() }
    return PairedDevice(id, response.optJSONObject("relay")?.let(RelayConfig::parse), seed, response.optionalString("role"))
}

internal fun sendingCopy(wire: String, deviceId: String): JSONObject = JSONObject(wire).put("device", deviceId)

// Leave room for Base64url expansion, timestamp, nonce and JSON framing.
internal fun deviceBodyBudget(envelopeBytes: Int) = (envelopeBytes.coerceIn(1024, MAX_ENVELOPE) - 1024) / 4 * 3

internal fun Vault.uploadBatch(destination: SyncDestination, excluded: Set<String> = emptySet()): List<Pair<String, JSONObject>> {
    val bodyBudget = deviceBodyBudget(MAX_ENVELOPE)
    return buildUploadBatch(destination, excluded, bodyBudget) { wire -> sendingCopy(wire, destination.device) }
}

internal fun guardedUploadIds(batch: List<Pair<String, JSONObject>>): Set<String> =
    batch.filter { it.second.optBoolean("distill_excluded") }.mapTo(mutableSetOf()) { it.first }

internal fun acceptsGuardedUpload(receipt: JSONObject): Boolean = receipt.opt("summary_exclusions") == true

internal fun checkDeleteReceipt(reply: JSONObject, requestedCount: Int) {
    // The hub counts every removed revision. A replay can remove zero rows, one root can remove many.
    require(requestedCount in 1..100)
    require(reply.integer("deleted") in 0L..9_007_199_254_740_991L)
}

internal fun Vault.applyUploadReceipt(
    destination: SyncDestination, ids: List<String>, body: JSONObject, guarded: Set<String> = emptySet(),
): Set<String> {
    val rejected = uploadReceipt(body, ids.size)
    val deferred = if (acceptsGuardedUpload(body)) emptySet() else guarded
    val conflicts = buildMap {
        for (entry in body.getJSONArray("rejected").objects()) {
            if (entry.optInt("status") != 409) continue
            val details = entry.optJSONObject("conflict") ?: continue
            val revision = details.optionalString("current_revision_id")
            if (revision != null && !revision.matches(Regex("[0-9A-HJKMNP-TV-Z]{26}"))) continue
            put(entry.getInt("index"), TranscriptLineConflict(revision, details.optionalString("current_text")))
        }
    }
    applyReceipt(destination, ids, rejected, deferred, conflicts)
    // An older hub rejects guarded records before storing any byte of their transcript.
    val positions = ids.indices.filter { ids[it] !in deferred }
    if (positions.isNotEmpty()) withOperationJournal(destination) {
        val failures = positions.mapIndexedNotNull { index, position -> index.takeIf { position in rejected } }.toSet()
        uploadReceipt(positions.map { ids[it] }, failures, body.getInt("accepted"), body.getInt("duplicates"))
    }
    return deferred
}

internal fun uploadReceipt(json: JSONObject, count: Int): Map<Int, String> {
    val rejected = json.getJSONArray("rejected")
    val accepted = json.integer("accepted")
    val duplicates = json.integer("duplicates")
    require(accepted in 0L..count.toLong() && duplicates in 0L..count.toLong() &&
        accepted + duplicates + rejected.length() == count.toLong())
    return buildMap {
        for (index in 0 until rejected.length()) {
            val entry = rejected.getJSONObject(index)
            val position = entry.integer("index")
            val reasons = entry.getJSONArray("errors").strings()
            require(position in 0L until count.toLong() && position.toInt() !in this && reasons.isNotEmpty())
            put(position.toInt(), reasons.joinToString("；"))
        }
    }
}

// The previous value is still present in some vaults' queued rejection receipts.
private const val LEGACY_RECORD_TOO_LARGE = "记录太大，无法发送"

/** Show one recognizable reason per record, even if its receipt listed several validation errors. */
internal fun rejectedRecordCategories(reasons: Map<String, Int>): Map<Int, Int> = buildMap {
    for ((reason, count) in reasons) {
        val label = reason.split('；').firstNotNullOfOrNull { part ->
            val field = part.substringBefore(' ')
            when {
                part == RECORD_TOO_LARGE || part == LEGACY_RECORD_TOO_LARGE || field in setOf("/body", "/title") && "must NOT have more than" in part -> R.string.rejection_too_long
                field == "/t_start" || field == "/t_end" -> R.string.rejection_invalid_time
                field == "/source" -> R.string.rejection_source
                field == "/device" -> R.string.rejection_device
                part == "/corrects 必须指向本设备的记录" -> R.string.rejection_correction_owner
                else -> null
            }
        } ?: R.string.rejection_format
        put(label, (get(label) ?: 0) + count)
    }
}.toList().sortedByDescending { it.second }.toMap()

internal fun syncLanguage(page: JSONObject): String? =
    top.jinso.tacit.i18n.AppLang.fromHub(page.optionalString("language"))?.code

private val summaryRecordId = Regex("[0-9A-HJKMNP-TV-Z]{26}")

internal fun summaryExclusion(id: String): RecordChange.SummaryExclusion {
    require(id.matches(summaryRecordId))
    return RecordChange.SummaryExclusion(id)
}

internal const val SYNC_PAGE_SIZE = 200
internal data class ChangePage(val cursor: Long, val more: Boolean, val changes: List<RecordChange>)

// The mailbox can receive a reply before the next pull. Validate exactly the same page in
// both paths before applying any of its privacy decisions.
internal fun readChangePage(page: JSONObject, cursor: Long): ChangePage {
    val next = page.integer("cursor")
    val more = page.get("more") as Boolean
    val rows = page.getJSONArray("changes")
    require(rows.length() <= SYNC_PAGE_SIZE && next >= cursor && (next > cursor || (!more && rows.length() == 0)))
    var last = cursor
    val changes = (0 until rows.length()).map {
        val row = rows.getJSONObject(it)
        val seq = row.integer("seq")
        require(seq > last && seq <= next)
        last = seq
        when (row.getString("kind")) {
            "delete" -> RecordChange.Delete(row.getString("id"), row.optionalString("source"), row.optionalString("source_ref"))
            "correction" -> RecordChange.Correction(row.getJSONObject("record"))
            "summary_exclusion" -> summaryExclusion(row.getString("id"))
            "participant_alias" -> RecordChange.ParticipantName(top.jinso.tacit.data.AliasChange.read(row))
            else -> error("Unknown sync change")
        }
    }
    return ChangePage(next, more, changes)
}

private const val MAX_UNACKNOWLEDGED_PAGES = 8

// The cursor returned to the caller is only a read position. Never acknowledge a resumed scan.
internal inline fun pullChanges(send: (String, JSONObject) -> JSONObject,
    onLanguage: (String) -> Unit = {}, onAliases: (Boolean) -> Unit = {},
    noinline onRelisten: ((Boolean) -> Unit)? = null,
    after: Long = 0L, canAcknowledge: () -> Boolean = { true },
    apply: (List<RecordChange>) -> Unit,
): Long {
    var cursor = after
    var contiguous = after == 0L
    var readAhead = 0
    val requestRelisten = onRelisten != null
    do {
        val body = JSONObject().put("cursor", cursor).put("summary_exclusions", true).put("participant_aliases", 1)
        if (requestRelisten) body.put("conversation_relisten", 1)
        val page = send("sync", body)
        onRelisten?.invoke(requestRelisten && page.opt("conversation_relisten") == 1)
        val aliases = page.optInt("participant_aliases") == 1
        onAliases(aliases)
        val (next, more, changes) = readChangePage(page, cursor)
        if (next > cursor) {
            apply(changes)
            contiguous = contiguous && canAcknowledge()
            if (contiguous) {
                val ack = JSONObject().put("cursor", next).put("summary_exclusions", true)
                if (aliases) ack.put("participant_aliases", 1)
                check(send("sync.ack", ack).get("ok") == true)
            } else readAhead++
        }
        syncLanguage(page)?.let(onLanguage)
        cursor = next
        // Each page may already contain 200 changes. Yield to outbound sync even on a growing queue.
        if (more && readAhead >= MAX_UNACKNOWLEDGED_PAGES) return cursor
    } while (more)
    return 0L
}


internal fun attachRecordContexts(body: JSONObject, ids: List<String>, contexts: Map<String, JSONObject>) {
    if (contexts.isEmpty()) return
    if (ids.size == 1) body.put("operation_context", contexts[ids.single()])
    else body.put("operation_contexts", JSONArray(ids.map { contexts[it] ?: JSONObject.NULL }))
}
