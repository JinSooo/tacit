package top.jinso.tacit.sync

import top.jinso.tacit.core.optionalString
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.resume
import org.bouncycastle.crypto.AsymmetricCipherKeyPair
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI

internal data class RelayConfig(val url: String, val space: String, val up: String, val down: String, val token: String,
    val sync: Boolean = false) {
    fun json() = JSONObject().put("url", url).put("space", space).put("up", up).put("down", down).put("token", token)
        .put("sync", true.takeIf { sync })

    companion object {
        fun parse(json: JSONObject): RelayConfig {
            val uri = URI(json.getString("url"))
            require(uri.host != null && uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null &&
                (uri.port == -1 || uri.port in 1..65535) &&
                (uri.scheme == "https" || uri.scheme == "http" && uri.host in setOf("127.0.0.1", "localhost")))
            val url = uri.toASCIIString().trimEnd('/')
            val space = json.getString("space").also { it.decode64(16) }
            val up = json.getString("up").also { it.decode64(16) }
            val down = json.getString("down").also { it.decode64(16) }
            val token = json.getString("token").also { require(it.matches(Regex("[A-Za-z0-9_-]{20,200}"))) }
            return RelayConfig(url, space, up, down, token, json.opt("sync") == true)
        }
    }
}

internal const val DEFAULT_MESSAGE_BYTES = 1024 * 1024
internal class RelayStatus(val status: Int) : IOException() {
    val unauthorized get() = status == 401 || status == 403
}

internal class RelayWaiting : IOException()
internal class RelayPairTimedOut : IOException()

// Cancel or timeout releases the caller immediately, even if HttpURLConnection is still waiting
// for a socket timeout. Use this only for HTTP calls that have their own timeouts.
internal suspend fun <T> awaitBlockingHttp(block: () -> T): T = suspendCancellableCoroutine { continuation ->
    Dispatchers.IO.dispatch(continuation.context, Runnable {
        if (continuation.isActive) {
            try { continuation.resume(block()) }
            catch (error: Exception) { continuation.resumeWithException(error) }
        }
    })
}
internal typealias RelayHttp = (String, String, String?, ByteArray?, Int, Int) -> DeviceHttpReply

internal class RelayMailbox(
    val config: RelayConfig, private val remainingMillis: (() -> Int)? = null,
    private val rateLimit: RelayRateLimit = RelayRateLimit(), private val http: RelayHttp = ::relayHttp,
) {
    private val prefix = "/v1/spaces/${config.space}/boxes"
    private val down = "$prefix/${config.down}/messages"
    val messageBytes: Int by lazy {
        try {
            val result = call("GET", "/v1/hello", token = null).json()
            require(result.integer("tacit_relay") == 1L)
            result.getJSONObject("limits").integer("message_bytes").coerceAtMost(MAX_ENVELOPE.toLong()).toInt()
                .also { require(it > 0) }
        } catch (error: CancellationException) {
            throw error
        } catch (error: RelayStatus) {
            if (error.unauthorized || error.status in setOf(429, 507)) throw error
            DEFAULT_MESSAGE_BYTES
        } catch (_: Exception) {
            DEFAULT_MESSAGE_BYTES
        }
    }

    fun put(request: DeviceEnvelope.Request) {
        if (request.json.size > messageBytes) throw EnvelopeTooLarge()
        call("PUT", "$prefix/${config.up}/messages/${request.nonce}", payload = request.json, statuses = setOf(200, 201))
    }

    fun syncGrant(): JSONObject = call("GET", "/v1/spaces/${config.space}/sync", limit = DEFAULT_MESSAGE_BYTES).json()

    fun publishSync(body: JSONObject, deleted: Boolean) {
        val bytes = body.toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > DEFAULT_MESSAGE_BYTES) throw EnvelopeTooLarge()
        val reply = call(if (deleted) "DELETE" else "PUT", "/v1/spaces/${config.space}/sync",
            payload = bytes, priority = deleted).json()
        check(reply.opt("ok") == true)
    }

    fun get(id: String, timeout: Int = 5_000): ByteArray? {
        val response = call("GET", "$down/$id", limit = MAX_ENVELOPE, statuses = setOf(200, 404), timeout = timeout)
        return response.body.takeIf { response.status == 200 }
    }

    fun delete(id: String) { call("DELETE", "$down/$id") }

    fun scan(visit: (String) -> Unit) {
        var after = "0"
        while (true) {
            val page = call("GET", "$down?after=$after&limit=100").json()
            val messages = page.getJSONArray("messages")
            for (i in 0 until messages.length()) {
                visit(messages.getJSONObject(i).getString("id").also { it.decode64(16) })
            }
            val next = page.optionalString("next") ?: return
            require(next.matches(Regex("[0-9]{1,15}")) && next.toLong() > after.toLong())
            after = next
        }
    }

    suspend fun await(id: String, until: Long, now: () -> Long = System::currentTimeMillis): ByteArray? {
        var interval = 250L
        while (true) {
            val remaining = until - now()
            if (remaining <= 0) return null
            awaitBlockingHttp { get(id, remaining.coerceAtMost(5_000).toInt()) }?.let { return it }
            delay(minOf(interval, (until - now()).coerceAtLeast(0)))
            interval = (interval * 2).coerceAtMost(2_000)
        }
    }

    private fun call(
        method: String, path: String, token: String? = config.token, payload: ByteArray? = null,
        limit: Int = 32 * 1024, statuses: Set<Int> = setOf(200), timeout: Int = 5_000, priority: Boolean = false,
    ): DeviceHttpReply {
        // The injected transport uses the same validation and HTTP status rules as production.
        val remaining = remainingMillis?.invoke() ?: timeout
        if (remaining <= 0) throw RelayWaiting()
        val previous = if (priority) null else rateLimit.beforeRequest(config.space)
        val reply = http(method, config.url + path, token, payload, limit, minOf(remaining, timeout))
        // A public hello can succeed even when this space is still over quota.
        if (!priority && (token != null || reply.status == 429)) {
            rateLimit.afterResponse(config.space, previous, reply.status, reply.retryAfter)
        }
        if (reply.status !in statuses) throw RelayStatus(reply.status)
        return reply
    }
}

private fun DeviceHttpReply.json() = JSONObject(body.toString(Charsets.UTF_8))

private fun relayHttp(
    method: String, url: String, token: String?, payload: ByteArray?, limit: Int, timeout: Int = 5_000,
): DeviceHttpReply {
    val connection = URI(url).toURL().openConnection() as HttpURLConnection
    try {
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        connection.connectTimeout = minOf(timeout, 2_500)
        connection.readTimeout = timeout
        connection.requestMethod = method
        if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
        if (payload != null) {
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setFixedLengthStreamingMode(payload.size)
            connection.outputStream.use { it.write(payload) }
        }
        val status = connection.responseCode
        if (status !in 200..299) return DeviceHttpReply(status, retryAfter = connection.getHeaderField("Retry-After"))
        val output = ByteArrayOutputStream()
        connection.inputStream.use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (output.size() + count > limit) throw EnvelopeTooLarge()
                output.write(buffer, 0, count)
            }
        }
        return DeviceHttpReply(status, output.toByteArray())
    } finally {
        connection.disconnect()
    }
}

internal suspend fun pairWithAvailableTransport(
    invite: Invitation, keys: AsymmetricCipherKeyPair, phoneName: String,
    findMac: suspend () -> String,
    rateLimit: RelayRateLimit = RelayRateLimit(),
    pendingRelay: RelayPairRequest? = null,
    continuity: JSONObject? = null,
    relayRequest: () -> RelayPairRequest = { RelayPairRequest(invite, keys, phoneName, continuity) },
    onRelayWaiting: suspend () -> Unit = {},
    relayHttp: RelayHttp = ::relayHttp,
    persist: (PairedDevice, String?) -> Unit,
) {
    val origin = try { if (pendingRelay?.submitted == true) null else findMac() } catch (error: MacUnavailable) {
        if (invite.relay == null) throw error
        null
    }
    if (origin == null) {
        val mailbox = RelayMailbox(requireNotNull(invite.relay), rateLimit = rateLimit, http = relayHttp)
        (pendingRelay ?: relayRequest()).pair(mailbox, onRelayWaiting = onRelayWaiting) { persist(it, null) }
    } else {
        val client = DeviceClient(invite.publicKey, keys, { deviceHttp(origin, it) })
        persist(pairDevice(invite, keys, phoneName, client::send, continuity), origin)
    }
}

/** Retain the nonce and keys for the life of the invitation so a retry can read the original receipt. */
internal class RelayPairRequest(private val invite: Invitation, keys: AsymmetricCipherKeyPair, phoneName: String,
    continuity: JSONObject? = null) {
    private val protocol = DeviceMessages(invite.publicKey, keys)
    private val request = protocol.request("pair", pairBody(invite, keys, phoneName, continuity))
    var submitted = false
        private set

    suspend fun pair(
        mailbox: RelayMailbox,
        waitMillis: Long = 90_000,
        onRelayWaiting: suspend () -> Unit = {},
        persist: (PairedDevice) -> Unit,
    ) {
        if (!invite.expiresAt.isAfter(java.time.Instant.now())) throw InviteExpired()
        if (!submitted) {
            awaitBlockingHttp { mailbox.put(request) }
            submitted = true
        }
        onRelayWaiting()
        val expires = invite.expiresAt.toEpochMilli()
        val remaining = expires - System.currentTimeMillis()
        if (remaining <= 0) throw InviteExpired()
        val wire = withTimeoutOrNull(minOf(waitMillis, remaining)) { mailbox.await(request.nonce, expires) }
            ?: if (System.currentTimeMillis() >= expires) throw InviteExpired() else throw RelayPairTimedOut()
        val message = protocol.open(wire, request.nonce)
        val body = protocol.response("pair", message)
        currentCoroutineContext().ensureActive()
        persist(pairedDevice(invite, body))
        try { awaitBlockingHttp { mailbox.delete(request.nonce) } }
        catch (_: IOException) { /* Temporary mail expires with the invitation. */ }
    }
}
