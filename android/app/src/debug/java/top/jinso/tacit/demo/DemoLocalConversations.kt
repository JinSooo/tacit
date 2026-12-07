package top.jinso.tacit.demo

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.audio.AudioErasureStore
import top.jinso.tacit.audio.AudioLedger
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.STORED_CONVERSATION_TITLE
import top.jinso.tacit.audio.audioClipId
import top.jinso.tacit.audio.audioRetryExhausted
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.sources.Sources
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit.MINUTES
import java.util.UUID

private const val RETRY_CLIP = "retry"

internal data class DemoBatch(val id: UUID, val retryStart: Long) {
    fun clipId(key: String): String =
        UUID.nameUUIDFromBytes("$id:$key".toByteArray(Charsets.UTF_8)).toString()

    companion object {
        fun create(now: Instant, zone: ZoneId): DemoBatch {
            val midnight = now.atZone(zone).toLocalDate().atStartOfDay(zone).toInstant()
            // Keep all three rows on the same day, even when the command runs just after midnight.
            val lastStart = if (now < midnight.plus(25, MINUTES)) midnight.minus(2, MINUTES)
                else now.minus(1, MINUTES)
            return DemoBatch(UUID.randomUUID(), lastStart.toEpochMilli())
        }
    }
}

internal interface DemoHistory {
    fun paired(): Boolean
    fun audioRefs(): Map<String, String?>
    fun audioRef(clipId: String): String
    fun ingest(draft: Draft, offset: ZoneOffset): String?
    fun record(id: String): HistoryRecord?
    fun summaryRecordIds(): Set<String>
    fun saveSummary(summary: ConversationSummary): Boolean
    fun hasCorrection(id: String): Boolean
    fun delete(id: String)
}

/** The receiver runs this under both the audio runtime and Vault locks. */
internal class DemoLocalConversations(
    private val history: DemoHistory,
    private val audio: AudioErasureStore,
    private val addClip: (ShortArray, Long, String) -> Unit,
) {
    /** A refusal is returned without changing data or remembering a new batch. */
    fun seed(
        batch: DemoBatch,
        zone: ZoneId,
        captureActive: Boolean,
        retainedFileIds: () -> Set<String>,
        rememberBatch: () -> Unit,
    ): String? {
        if (history.paired()) return "A computer pairing is present"
        if (captureActive) return "Microphone capture is active"
        val refs = history.audioRefs()
        val clipIds = demoConversationFixtures.map { batch.clipId(it.key) }
        val demoRefs = clipIds.map(history::audioRef)
        val retryClipId = batch.clipId(RETRY_CLIP)
        if (refs.values.any { it !in demoRefs } ||
            retainedFileIds().any { it != retryClipId } ||
            audio.clips().any { it.audioClipId() != retryClipId } ||
            audio.transcripts().any { it.getString("clipId") !in clipIds }
        ) return "Non-demo recordings are present"

        rememberBatch() // Durable ownership before either store can change.
        val idsByRef = refs.entries.associate { (id, ref) -> ref to id }
        val summarized = history.summaryRecordIds()
        for ((index, fixture) in demoConversationFixtures.withIndex()) {
            val clipId = clipIds[index]
            val start = batch.retryStart - (index + 1) * 11 * 60_000L
            val publication = fixture.publication(clipId, start, zone)
            val id = idsByRef[demoRefs[index]] ?: checkNotNull(history.ingest(
                Draft(Sources.AUDIO, STORED_CONVERSATION_TITLE, publication.body,
                    publication.start, publication.end, sourceRef = "audio:$clipId", method = "asr"),
                publication.offset,
            )) { "Demo transcript could not be saved; clear the batch and try again" }
            val record = checkNotNull(history.record(id))
            rememberTranscript(clipId, record)
            if (id !in summarized) check(history.saveSummary(fixture.summaryFor(record))) {
                "Demo summary could not be saved; clear the batch and try again"
            }
        }
        if (audio.clips().none { it.audioClipId() == retryClipId }) {
            addClip(ShortArray(4 * SAMPLE_RATE), batch.retryStart, retryClipId)
        }
        val clip = audio.clips().single { it.audioClipId() == retryClipId }
        // Model a failure before speech analysis. The existing Retry path can try this silent PCM.
        val ledger = AudioLedger(audio)
        while (!clip.audioRetryExhausted()) ledger.recordAudioFailure(clip)
        return null
    }

    private fun rememberTranscript(clipId: String, record: HistoryRecord) {
        if (audio.transcripts().any { it.getString("recordId") == record.id }) return
        val previous = audio.index.optJSONArray("transcripts")
        // Use the retained text path for a published recording whose original PCM is unavailable.
        val row = JSONObject().put("recordId", record.id).put("clipId", clipId).put("conversationId", clipId)
            .put("start", record.start).put("end", requireNotNull(record.end)).put("utterances", JSONArray())
        audio.index.put("transcripts", JSONArray(audio.transcripts() + row))
        try {
            audio.save()
        } catch (error: Exception) {
            audio.index.put("transcripts", previous)
            throw error
        }
    }

    fun clear(batch: DemoBatch, stopSample: (String) -> Unit): String? {
        val textClipIds = demoConversationFixtures.map { batch.clipId(it.key) }.toSet()
        val retryClipId = batch.clipId(RETRY_CLIP)
        val demoRefs = (textClipIds + retryClipId).map(history::audioRef)
        val demoRecordIds = history.audioRefs().filterValues { it in demoRefs }.keys
        // Vault deletion also removes corrections. Keep the batch if a user added one to it.
        if (demoRecordIds.any(history::hasCorrection)) return "A demo transcript has a correction"
        demoRecordIds.forEach(history::delete)
        stopSample(retryClipId)
        audio.erase(
            clipIds = setOf(retryClipId),
            removeConversation = { false },
            removeTranscript = { it.getString("clipId") in textClipIds || it.getString("clipId") == retryClipId },
        )
        return null
    }
}
