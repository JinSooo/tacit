package top.jinso.tacit.data

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import java.security.MessageDigest
import java.util.PriorityQueue
import java.util.UUID

private const val RETENTION_MS = 30 * 86_400_000L
private const val CAPTURE_RESAMPLE_MS = 86_400_000L

internal enum class Operation(val wire: String) {
    UPLOAD("sync.upload"), TRANSCRIBE("audio.transcribe"), CAPTURE_STATE("capture.state"),
}

internal enum class CaptureState(val control: String, val wire: String) {
    ENABLED("source", "enabled"), DISABLED("source", "disabled"),
    GRANTED("permission", "granted"), DENIED("permission", "denied"),
    UNDETERMINED("permission", "undetermined"), UNKNOWN("permission", "unknown"),
}

internal enum class OperationError(val wire: String) {
    NETWORK("network"), TIMEOUT("timeout"), STORAGE("storage"), STORAGE_BUSY("storage_busy"),
    INVALID_INPUT("invalid_input"), PERMISSION("permission"), INTERRUPTED("interrupted"), UNKNOWN("unknown"),
}

internal fun localOperationFailure(error: Exception): OperationFailure = OperationFailure(when (error) {
    is InterruptedException, is java.util.concurrent.CancellationException -> OperationError.INTERRUPTED
    is SecurityException -> OperationError.PERMISSION
    is IllegalArgumentException -> OperationError.INVALID_INPUT
    is java.net.SocketTimeoutException -> OperationError.TIMEOUT
    is java.io.IOException -> OperationError.STORAGE
    else -> OperationError.UNKNOWN
})

internal data class OperationFailure(val code: OperationError, val status: Int? = null) {
    fun attrs() = JSONObject().put("error_code", code.wire).put("retryable", true).put("status_code", status)
}

internal data class OperationBatch(val events: List<JSONObject>, val gaps: List<JSONObject>) {
    fun body() = JSONObject().put("events", JSONArray(events)).apply {
        if (gaps.isNotEmpty()) put("gaps", JSONArray(gaps))
    }

    fun matchesReceipt(accepted: Long, gaps: Long): Boolean =
        accepted == events.size.toLong() && gaps == this.gaps.size.toLong()

    companion object {
        fun read(body: JSONObject) = OperationBatch(body.getJSONArray("events").entries(), body.optJSONArray("gaps").entries())
    }
}

internal data class OperationMail(
    val box: String, val batch: OperationBatch, val nonce: String, val wire: String, val at: Long,
    val posted: Boolean = false,
)

internal data class OperationEventKey(val trace: String, val seq: Int)
private fun JSONObject.eventKey() = OperationEventKey(getString("trace_key"), getInt("seq"))

/** Identifiers used for local lookup are hashed with the pairing scope and never put on the wire. */
internal fun operationScope(destination: SyncDestination) = digest(destination.hub + ":" + destination.device)

private fun digest(value: String): String {
    val bytes = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
    return buildString(bytes.size * 2) {
        for (byte in bytes) {
            append(Character.forDigit((byte.toInt() and 0xff) shr 4, 16))
            append(Character.forDigit(byte.toInt() and 0xf, 16))
        }
    }
}

private fun token() = UUID.randomUUID().toString().replace("-", "")
private fun JSONArray?.entries(): List<JSONObject> = if (this == null) emptyList()
    else List(length()) { getJSONObject(it) }

/** Bounded in-memory index of the encrypted Vault rows. A Vault lock covers each update. */
internal class OperationJournal(
    state: JSONObject?, val scope: String, private var now: Long,
    private val queueLimit: Int = 2_048, private val traceLimit: Int = 4_096,
) {
    private val prior = state?.takeIf { it.optString("scope") == scope }
    private val traces = prior?.optJSONObject("traces") ?: JSONObject()
    private val events = prior?.optJSONArray("events").entries().toMutableList()
    // Every Vault call advances the clock under the database lock. The lower bounds may be
    // stale after an ack or a retry, but can only cause an early scan, never a late expiry.
    private var oldestEvent = Long.MIN_VALUE
    private var oldestTrace = Long.MIN_VALUE
    private data class Completed(val key: String, val at: Long, val order: Long)
    private val completed = PriorityQueue(compareBy<Completed> { it.at }.thenBy { it.order })
    private var completionOrder = 0L
    private val captureStates = prior?.optJSONObject("captureStates") ?: JSONObject()
    private var frozenGap = prior?.optJSONObject("frozenGap")
    private var pendingGap = prior?.optJSONObject("pendingGap")
    private var unavailableUntil = prior?.optLong("unavailableUntil") ?: 0L
    var mail: OperationMail? = prior?.optJSONObject("mail")?.let {
        OperationMail(it.getString("box"), OperationBatch.read(it.getJSONObject("body")),
            it.getString("nonce"), it.getString("wire"), it.getLong("at"), it.getBoolean("posted"))
    }
        private set
    var metadataChanged = prior !== state || state == null
        private set
    val traceUpdates = mutableMapOf<String, JSONObject?>()
    val eventUpdates = mutableMapOf<OperationEventKey, JSONObject?>()
    val changed get() = metadataChanged || traceUpdates.isNotEmpty() || eventUpdates.isNotEmpty()

    init { advance(now) }

    fun advance(at: Long) {
        now = at
        val cutoff = now - RETENTION_MS
        if (oldestEvent <= cutoff) {
            oldestEvent = Long.MAX_VALUE
            removeEvents {
                val time = it.getLong("at_ms")
                if (time > cutoff) oldestEvent = minOf(oldestEvent, time)
                time <= cutoff
            }
        }
        for (control in captureStates.keys().asSequence().toList()) {
            if (captureStates.getJSONObject(control).getLong("at") <= now - CAPTURE_RESAMPLE_MS) {
                captureStates.remove(control)
                metadataChanged = true
            }
        }
        if (oldestTrace <= cutoff) {
            oldestTrace = Long.MAX_VALUE
            completed.clear()
            val keys = traces.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val trace = traces.getJSONObject(key)
                val time = trace.getLong("at")
                if (time <= cutoff) {
                    keys.remove()
                    traceUpdates[key] = null
                } else {
                    oldestTrace = minOf(oldestTrace, time)
                    if (trace.optBoolean("done")) completed.add(Completed(key, time, completionOrder++))
                }
            }
        }
        if (frozenGap?.getLong("from_ms")?.let { it <= cutoff } == true) {
            frozenGap = null
            metadataChanged = true
        }
        if (pendingGap?.getLong("from_ms")?.let { it <= cutoff } == true) {
            pendingGap = null
            metadataChanged = true
        }
        if (mail?.batch?.events?.any { it.getLong("at_ms") <= cutoff } == true ||
            mail?.batch?.gaps?.any { it.getLong("from_ms") <= cutoff } == true) {
            saveMail(null)
        }
    }

    fun markStored() {
        traceUpdates.clear()
        eventUpdates.clear()
        metadataChanged = false
    }

    fun snapshot() = metadata().put("traces", traces).put("events", JSONArray(events))

    fun metadata() = JSONObject().put("scope", scope)
        .put("captureStates", captureStates)
        .put("frozenGap", frozenGap).put("pendingGap", pendingGap).put("mail", mail?.let {
            JSONObject().put("box", it.box).put("body", it.batch.body()).put("wire", it.wire)
                .put("nonce", it.nonce).put("at", it.at).put("posted", it.posted)
        }).put("unavailableUntil", unavailableUntil)

    private fun key(op: Operation, item: String) = digest(scope + ":" + op.wire + ":" + item)

    private data class Trace(val key: String, val payload: JSONObject)

    private fun begin(
        op: Operation, item: String, attrs: JSONObject, at: Long = now, reportOverflow: Boolean = true,
    ): Trace? {
        val entry = key(op, item)
        traces.optJSONObject(entry)?.let { return Trace(entry, it).takeUnless { it.payload.optBoolean("done") } }
        if (traces.length() >= traceLimit) {
            // Completed items are no longer selected by the business queues. Keep active retry identities.
            val evicted = completed.poll()
            if (evicted == null) {
                if (reportOverflow) dropped(2)
                return null
            }
            traces.remove(evicted.key)
            traceUpdates[evicted.key] = null
        }
        val trace = Trace(entry, JSONObject().put("key", token()).put("seq", 0).put("attempt", 0))
        traces.put(entry, trace.payload)
        append(op, trace, "intent", "running", at = at)
        append(op, trace, "accepted", "running", attrs.put("status", "queued"), at)
        return trace
    }

    private fun active(op: Operation, item: String): Trace? {
        val entry = key(op, item)
        return traces.optJSONObject(entry)?.takeUnless { it.optBoolean("done") }?.let { Trace(entry, it) }
    }

    private fun append(
        op: Operation, trace: Trace, phase: String, outcome: String, attrs: JSONObject? = null, at: Long = now,
    ): Int {
        val seq = trace.payload.getInt("seq") + 1
        trace.payload.put("seq", seq).put("at", now)
        oldestTrace = minOf(oldestTrace, now)
        if (phase == "result") {
            trace.payload.put("done", true)
            completed.add(Completed(trace.key, now, completionOrder++))
        }
        traceUpdates[trace.key] = trace.payload
        enqueue(op, trace.payload.getString("key"), seq, at, phase, outcome, attrs)
        return seq
    }

    private fun enqueue(
        op: Operation, trace: String, seq: Int, at: Long, phase: String, outcome: String, attrs: JSONObject?,
    ): Boolean {
        if (events.size >= queueLimit) {
            dropped(1)
            return false
        }
        val event = JSONObject().put("trace_key", trace).put("operation", op.wire)
            .put("seq", seq).put("at_ms", at).put("phase", phase).put("outcome", outcome).put("attrs", attrs)
        events += event
        oldestEvent = minOf(oldestEvent, at)
        eventUpdates[event.eventKey()] = event
        return true
    }

    fun captureState(state: CaptureState, at: Long): Boolean {
        if (at <= now - RETENTION_MS) return false
        val previous = captureStates.optJSONObject(state.control)
        if (previous?.optString("value") == state.wire && at - previous.getLong("at") in 0L until CAPTURE_RESAMPLE_MS) return false
        val attrs = JSONObject().put("control", state.control).put("target", "audio").put("value", state.wire)
        if (!enqueue(Operation.CAPTURE_STATE, token(), 1, at, "result", "succeeded", attrs)) return false
        captureStates.put(state.control, JSONObject().put("value", state.wire).put("at", at))
        metadataChanged = true
        return true
    }

    private fun dropped(count: Int) {
        val gap = pendingGap ?: JSONObject().put("id", token()).put("from_ms", now)
        gap.put("to_ms", maxOf(gap.optLong("to_ms"), now))
            .put("from_ms", minOf(gap.getLong("from_ms"), now))
            .put("dropped", (gap.optLong("dropped") + count).coerceAtMost(Int.MAX_VALUE.toLong()))
        pendingGap = gap
        metadataChanged = true
    }

    private fun attempt(op: Operation, trace: Trace, status: String): JSONObject {
        val count = trace.payload.getInt("attempt") + 1
        trace.payload.put("attempt", count)
        val attrs = JSONObject().put("status", status).put("attempt", count)
        if (op == Operation.UPLOAD) attrs.put("record_count", 1)
        val seq = append(op, trace, "attempt", "running", attrs)
        return JSONObject().put("trace_key", trace.payload.getString("key")).put("operation", op.wire).put("seq", seq)
    }

    fun uploadQueued(id: String, audio: Boolean = false) {
        val trace = begin(Operation.UPLOAD, id, JSONObject().put("record_count", 1)) ?: return
        // Counters live only on the local encrypted trace, not in published event attributes.
        if (audio && !trace.payload.has("audioQueued")) trace.payload.put("audioQueued", now)
    }

    fun audioUploadTimes(): List<Pair<Long, Long>> = traces.keys().asSequence().mapNotNull { key ->
        val t = traces.getJSONObject(key)
        if (!t.optBoolean("audioReceived") || !t.has("audioFirstSend")) return@mapNotNull null
        val sent = t.getLong("audioFirstSend")
        val wait = sent - t.getLong("audioQueued")
        val delivery = t.getLong("at") - sent
        (wait to delivery).takeIf { wait >= 0 && delivery >= 0 }
    }.toList()

    fun uploadAttempts(ids: List<String>): Map<String, JSONObject> = buildMap {
        for (id in ids) {
            val trace = begin(Operation.UPLOAD, id, JSONObject().put("record_count", 1)) ?: continue
            if (trace.payload.has("audioQueued") && !trace.payload.has("audioFirstSend")) {
                trace.payload.put("audioFirstSend", now)
            }
            put(id, attempt(Operation.UPLOAD, trace, "sending"))
        }
    }

    fun uploadResubmitted(ids: List<String>) {
        for (id in ids) active(Operation.UPLOAD, id)?.let {
            // Retrying the saved envelope reuses its original attempt and nonce.
            append(Operation.UPLOAD, it, "state", "running", JSONObject().put("status", "requeued"))
        }
    }

    fun uploadFailure(ids: List<String>, failure: OperationFailure) {
        for (id in ids) active(Operation.UPLOAD, id)?.let {
            append(Operation.UPLOAD, it, "error", "failed", failure.attrs())
        }
    }

    fun uploadReceipt(ids: List<String>, rejected: Set<Int>, accepted: Int, duplicates: Int) {
        val acknowledged = ids.size - rejected.size
        ids.forEachIndexed { index, id ->
            val trace = active(Operation.UPLOAD, id) ?: return@forEachIndexed
            val refused = index in rejected
            val attrs = JSONObject().put("record_count", 1).put("rejected", if (refused) 1 else 0)
            if (refused) attrs.put("accepted", 0).put("duplicates", 0)
            else {
                if (trace.payload.has("audioQueued")) trace.payload.put("audioReceived", true)
                attrs.put("status", "acknowledged")
                // The hub returns aggregate accepted/duplicate counts. Mixed receipts cannot attribute these per record.
                if (accepted == acknowledged) attrs.put("accepted", 1).put("duplicates", 0)
                if (duplicates == acknowledged) attrs.put("accepted", 0).put("duplicates", 1)
            }
            append(Operation.UPLOAD, trace, "result", if (refused) "failed" else "succeeded", attrs)
        }
    }

    fun audioCaptured(id: String, durationMs: Long, captureScope: String, capturedAt: Long, recovering: Boolean = false) {
        if (captureScope != scope || capturedAt <= now - RETENTION_MS || traces.has(key(Operation.TRANSCRIBE, id))) return
        val at = minOf(now, capturedAt)
        val trace = begin(Operation.TRANSCRIBE, id, JSONObject(), at, reportOverflow = !recovering) ?: return
        append(Operation.TRANSCRIBE, trace, "state", "running",
            JSONObject().put("status", "captured").put("duration_ms", durationMs), at)
    }

    fun audioAttempt(id: String) {
        active(Operation.TRANSCRIBE, id)?.let { attempt(Operation.TRANSCRIBE, it, "processing") }
    }

    fun audioFailure(id: String, failure: OperationFailure) {
        active(Operation.TRANSCRIBE, id)?.let { append(Operation.TRANSCRIBE, it, "error", "failed", failure.attrs()) }
    }

    fun audioInterrupted(id: String) {
        active(Operation.TRANSCRIBE, id)?.let {
            append(Operation.TRANSCRIBE, it, "state", "running", JSONObject().put("status", "interrupted"))
        }
    }

    fun audioFinished(id: String, result: AudioOperationResult) {
        active(Operation.TRANSCRIBE, id)?.let {
            val attrs = JSONObject().put("status", result.status)
            if (result == AudioOperationResult.PUBLISHED || result == AudioOperationResult.RECOVERED) attrs.put("record_count", 1)
            append(Operation.TRANSCRIBE, it, "result", result.outcome, attrs)
        }
    }

    fun batch(eventLimit: Int = 64): OperationBatch? {
        require(eventLimit in 1..64)
        if (now < unavailableUntil) return null
        if (frozenGap == null && pendingGap != null) {
            frozenGap = pendingGap
            pendingGap = null
            metadataChanged = true
        }
        if (events.isEmpty() && frozenGap == null) return null
        return OperationBatch(events.take(eventLimit), listOfNotNull(frozenGap))
    }

    fun acknowledge(batch: OperationBatch, accepted: Long, gaps: Long) {
        if (!batch.matchesReceipt(accepted, gaps)) return
        val keys = batch.events.map { it.eventKey() }
        if (keys.size <= events.size && keys.indices.all { events[it].eventKey() == keys[it] }) {
            keys.forEach { eventUpdates[it] = null }
            events.subList(0, keys.size).clear()
        } else {
            // Older receipts may overlap an expired or already acknowledged prefix.
            val acknowledged = keys.toSet()
            removeEvents { it.eventKey() in acknowledged }
        }
        if (batch.gaps.any { it.getString("id") == frozenGap?.optionalString("id") }) {
            frozenGap = null
            metadataChanged = true
        }
    }

    private fun removeEvents(remove: (JSONObject) -> Boolean) {
        events.removeAll {
            val discard = remove(it)
            if (discard) eventUpdates[it.eventKey()] = null
            discard
        }
    }

    fun saveMail(value: OperationMail?) {
        mail = value
        metadataChanged = true
    }

    fun unsupported() {
        unavailableUntil = now + 6 * 3_600_000L
        metadataChanged = true
    }
}

internal enum class AudioOperationResult(val outcome: String, val status: String?) {
    PUBLISHED("succeeded", null), RECOVERED("succeeded", "recovered"),
    SKIPPED("succeeded", "skipped"), WITHDRAWN("cancelled", "skipped"),
    UNKNOWN("unknown", "recovered"),
}
