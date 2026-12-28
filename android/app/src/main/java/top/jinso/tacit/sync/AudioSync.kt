package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import top.jinso.tacit.audio.AudioPurge
import top.jinso.tacit.audio.AudioRecordDeletion
import top.jinso.tacit.audio.SegmentCleanupFence
import top.jinso.tacit.audio.UnknownAudioRange
import top.jinso.tacit.core.LINE_CORRECTION_KEY
import top.jinso.tacit.core.SPEAKER_CORRECTION_KEY
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.SummaryRecordLimits
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.learnSummaryPointLimit
import top.jinso.tacit.data.summaryUploadPointLimit
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime

/**
 * A computer's explicit audio cleanup (docs/contracts.md §5.4). Only `purge_before` and `delete_conversations` are
 * read; an older hub's `retention_days`, `voiceprint` and `sample_requests` never change this phone.
 */
internal data class ExplicitCleanup(val purgeBefore: String?, val deleted: List<String>) {
    val cutoff: Instant? = purgeBefore?.let { OffsetDateTime.parse(it).toInstant() }
    val isEmpty: Boolean get() = purgeBefore == null && deleted.isEmpty()
    val physicalRefs: Set<String> get() = deleted.filterNotTo(mutableSetOf()) { it.startsWith("cut-") }

    companion object {
        fun request(): JSONObject = JSONObject().put("device_local_audio", true)

        fun parse(body: JSONObject): ExplicitCleanup {
            val purge = body.optionalString("purge_before")
            val deleted = body.getJSONArray("delete_conversations").strings().also { refs ->
                require(refs.all { it.isNotBlank() && it.length <= 512 })
            }
            return ExplicitCleanup(purge, deleted)
        }
    }

    fun ack(): JSONObject = JSONObject().put("purged_at", purgeBefore).put("deleted", JSONArray(deleted))
}

/** Poll every round, but acknowledge only explicit work that was safely applied on this phone. */
internal suspend fun syncExplicitCleanup(
    send: suspend (String, JSONObject) -> JSONObject,
    pending: SegmentCleanupFence? = null,
    erased: (String) -> Boolean = { false },
    receive: (Long?, Set<String>) -> AudioPurge?,
    apply: (AudioPurge?, Set<String>) -> Unit,
) {
    val received = ExplicitCleanup.parse(send("audio.sync", ExplicitCleanup.request()))
    // Pin the authenticated request before any deferral. A fast computer must not
    // advance its effective cutoff when a prepared cut releases, even after restart.
    val purge = receive(received.cutoff?.toEpochMilli(), received.physicalRefs)
    if (received.isEmpty) return
    // A cut reference is not a physical clip key. Its ordinary delete carries the record ID and
    // scrubs exactly that fragment. Until then it must stay in the hub's queue, even on a retry.
    val cleanup = ExplicitCleanup(
        received.purgeBefore?.takeUnless {
            pending?.overlaps(Long.MIN_VALUE, checkNotNull(purge).verifyBefore) == true
        },
        received.deleted.filter { ref ->
            pending?.holds(ref) != true && (!ref.startsWith("cut-") || erased(ref))
        },
    )
    if (cleanup.isEmpty) return
    try {
        apply(purge.takeIf { cleanup.purgeBefore != null }, cleanup.physicalRefs)
    } catch (_: UnknownAudioRange) {
        // Leave the authenticated request on the hub. A later round can recheck the same range.
        return
    }
    check(send("audio.sync.ack", cleanup.ack()).get("acknowledged") == true)
}

internal fun applyRecordingDeletes(
    deletes: List<AudioRecordDeletion>,
    erase: (List<AudioRecordDeletion>, () -> Unit) -> Unit,
    save: () -> Unit,
): Boolean {
    var saving = false
    try {
        erase(deletes) {
            saving = true
            save()
        }
    } catch (error: UnknownAudioRange) {
        if (saving) throw error
        return false
    }
    check(saving)
    return true
}

/** Hold the runtime lock through the Vault transaction, including a mixed page on which only
 * some ranges are known. Do not publish earlier corrections before discovering a later hold. */
internal class RecordingPageAudio(
    private val lock: Any,
    private val deletionsFor: (List<RecordChange>) -> List<AudioRecordDeletion>,
    private val withdrawText: (String) -> Unit,
    private val erase: (List<AudioRecordDeletion>, () -> Unit) -> Unit,
) {
    fun apply(page: List<RecordChange>, save: (Set<String>) -> Unit) {
        val deletes = deletionsFor(page)
        if (deletes.isEmpty()) return save(emptySet())
        synchronized(lock) {
            if (applyRecordingDeletes(deletes, erase) { save(emptySet()) }) return
            // The batch failed before it could save the text. Only a mixed audio batch needs
            // narrower attempts. The audio store supports replay after an interrupted erasure.
            val waiting = deletes.filter { deletes.size == 1 || !applyRecordingDeletes(listOf(it), erase) {} }
                .mapTo(linkedSetOf()) { it.id }
            // Vault.deleteTree normally retires the temporary transcript in the same transaction.
            // Don't retry an old export just because the local PCM cannot be erased yet.
            waiting.forEach(withdrawText)
            save(waiting)
        }
    }
}

/** Only a hint under the sync mutex. Losing it on restart safely replays the unacknowledged pages. */
internal class RecordingReadAhead(val destination: SyncDestination? = null) {
    var after = 0L
    var held = emptySet<String>()
}

/** Track the same two revision links as Vault's deletion closure, including edits not yet on disk. */
internal class RecordingPageWriter(
    private val held: MutableSet<String>,
    private val fenced: Set<String>,
    private val correctionsOf: (Set<String>) -> Set<String>,
    private val audio: RecordingPageAudio?,
    private val save: (List<RecordChange>) -> Unit,
) {
    fun hold(ids: Set<String>) {
        val added = ids - held
        if (added.isEmpty()) return
        held += added
        held += correctionsOf(added)
    }

    private fun independent(page: List<RecordChange>): List<RecordChange> {
        if (held.isEmpty() && fenced.isEmpty()) return page
        // A revision may appear before its parent. Resolve dependencies first, then keep wire order.
        val children = mutableMapOf<String, MutableList<String>>()
        val ids = page.map { change ->
            when (change) {
                is RecordChange.Delete -> change.id
                is RecordChange.SummaryExclusion -> change.id
                is RecordChange.ParticipantName -> change.change.recordId
                is RecordChange.Correction -> {
                    val record = change.record
                    val id = record.getString("id")
                    children.getOrPut(record.getString("corrects"), ::mutableListOf).add(id)
                    val extra = record.optJSONObject("context")?.optJSONObject("extra")
                    val revision = extra?.optJSONObject(LINE_CORRECTION_KEY) ?: extra?.optJSONObject(SPEAKER_CORRECTION_KEY)
                    revision?.optionalString("expected_revision_id")?.let { children.getOrPut(it, ::mutableListOf).add(id) }
                    id
                }
            }
        }
        val pending = children.keys.filterTo(ArrayDeque()) { it in held || it in fenced }
        while (pending.isNotEmpty()) {
            for (child in children[pending.removeFirst()].orEmpty()) if (held.add(child)) pending.addLast(child)
        }
        for (id in ids) if (id in fenced) held += id
        return page.filterIndexed { index, _ -> ids[index] !in held }
    }

    fun apply(page: List<RecordChange>, withdraw: (Set<String>) -> Unit) {
        if (page.isEmpty()) return save(page)
        val ready = independent(page)
        if (ready.isEmpty()) return
        // Withdraw titles while all old correction links still exist, even if PCM must wait.
        val ids = ready.filterIsInstance<RecordChange.Delete>().mapTo(linkedSetOf()) { it.id }
        if (ids.isNotEmpty()) withdraw(ids)
        if (audio == null || ids.isEmpty()) return save(ready)
        audio.apply(ready) { waiting ->
            hold(waiting)
            val changes = if (waiting.isEmpty()) ready else independent(ready)
            if (changes.isNotEmpty()) save(changes)
        }
    }
}

/** Only a contiguous prefix can be acknowledged. Later independent changes are safe to replay. */
internal inline fun pullRecordingChanges(
    send: (String, JSONObject) -> JSONObject,
    onLanguage: (String) -> Unit = {}, onAliases: (Boolean) -> Unit = {},
    noinline onRelisten: ((Boolean) -> Unit)? = null,
    defer: (RecordChange.Delete) -> Boolean,
    noinline withdraw: (Set<String>) -> Unit,
    deferredAudio: (List<RecordChange.Delete>) -> Set<String> = { emptySet() },
    readAhead: RecordingReadAhead = RecordingReadAhead(),
    fenced: Set<String> = emptySet(),
    noinline correctionsOf: (Set<String>) -> Set<String> = { emptySet() },
    audio: RecordingPageAudio? = null,
    noinline apply: (List<RecordChange>) -> Unit,
) {
    val heldIds = if (readAhead.after == 0L) mutableSetOf() else readAhead.held.toMutableSet()
    val protected = if (fenced.isEmpty()) fenced else fenced + correctionsOf(fenced)
    val writer = RecordingPageWriter(heldIds, protected, correctionsOf, audio, apply)
    var finished = false
    try {
        readAhead.after = pullChanges(send, onLanguage, onAliases, onRelisten, readAhead.after, { heldIds.isEmpty() }) { page ->
            val deletions = page.filterIsInstance<RecordChange.Delete>()
            val held = deferredAudio(deletions)
            writer.hold(deletions.filter { it.id in held || defer(it) }.mapTo(hashSetOf()) { it.id })
            writer.apply(page, withdraw)
        }
        finished = true
    } finally {
        // A relay round can pause between any two pages. Its next attempt deposits writes first.
        readAhead.held = if (finished) heldIds else readAhead.held + heldIds
    }
}

/** Count complete wire items, after applying the receiver's point limit. Never cut a talk to fit a mailbox. */
internal class SummaryUpload(
    connection: JSONObject, summarizing: Boolean, envelopeBytes: Int,
    private val held: Set<String> = emptySet(),
) {
    private val pointLimit = connection.summaryUploadPointLimit()
    private val items = JSONArray()
    val body = JSONObject().put("summarizing", summarizing).put("summaries", items)
    private var remaining = deviceBodyBudget(envelopeBytes) - body.toString().toByteArray().size

    fun add(summary: ConversationSummary): Boolean {
        if (held.isNotEmpty() && (summary.recordIds.any(held::contains) ||
                summary.recordRevisions?.values?.any(held::contains) == true)) return false
        val item = summary.uploadJson(pointLimit)
        val bytes = item.toString().toByteArray().size + if (items.length() == 0) 0 else 1
        if (bytes > remaining) return false
        items.put(item)
        remaining -= bytes
        return true
    }
}

internal suspend fun syncSummaryOperations(
    connection: JSONObject,
    pullBody: JSONObject,
    send: suspend (String, JSONObject) -> JSONObject,
    relay: Boolean,
    saveLimit: () -> Unit,
    receiveSummaries: (JSONObject) -> Unit,
    uploadSummaries: suspend (SummaryRecordLimits, suspend (String, JSONObject) -> JSONObject) -> Unit,
) {
    suspend fun sendAndLearn(op: String, body: JSONObject): JSONObject {
        val reply = send(op, body)
        if (connection.learnSummaryPointLimit(reply)) saveLimit()
        return reply
    }

    // Learn what this hub accepts before any upload can be acknowledged with fewer points.
    try {
        val reply = sendAndLearn("conversations", pullBody)
        receiveSummaries(reply)
        uploadSummaries(SummaryRecordLimits(reply), ::sendAndLearn)
    } catch (error: Exception) {
        if (!ignoreSummaryError(error, relay)) throw error
    }
}

private fun ignoreSummaryError(error: Exception, relay: Boolean): Boolean {
    if (error is DeviceStatus && error.status == 426) return false
    if (error is CancellationException || error is DeviceRemoved) return false
    return !relay || (error is DeviceStatus && error.status in setOf(400, 404))
}

internal suspend fun Vault.pushOwnSummaries(
    destination: SyncDestination, connection: JSONObject = requireNotNull(syncConnection()),
    limits: SummaryRecordLimits = SummaryRecordLimits(),
    envelopeBytes: Int = MAX_ENVELOPE,
    held: Set<String> = emptySet(),
    send: suspend (String, JSONObject) -> JSONObject,
) {
    val summarizing = summaryModel()?.optBoolean("enabled") == true
    val upload = SummaryUpload(connection, summarizing, envelopeBytes, held)
    val unsent = if (summarizing) unsentSummaries(destination, limits, upload::add) else emptyList()
    val reply = send("conversations.put", upload.body)
    val processed = (reply.getJSONArray("saved").strings() + reply.getJSONArray("stale").strings()).toSet()
    reply.optJSONArray("excluded_record_ids")?.let { ids ->
        applyChanges(destination, ids.strings().map(::summaryExclusion))
    }
    markSummariesSent(destination, unsent, processed)
}
