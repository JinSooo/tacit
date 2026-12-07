package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import top.jinso.tacit.data.AudioOperationResult
import top.jinso.tacit.data.OperationJournal
import top.jinso.tacit.data.localOperationFailure
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

internal interface SpeechEngine {
    fun segments(pcm: FloatArray): List<VoiceSegment>
    fun transcribe(samples: FloatArray): String
    fun finishAnalysis() = Unit
    fun finishTranscription() = Unit
}
internal data class AudioPublication(val clipId: String,
    val body: String, val start: Long, val end: Long, val offset: ZoneOffset)

private val transcriptClock = DateTimeFormatter.ofPattern("HH:mm:ss", Locale.ROOT)
private val transcriptLineBreak = Regex("\\R")
internal fun publishedUtteranceText(utterance: JSONObject): String? =
    utterance.optString("text").trim().takeIf { it.any(Char::isLetterOrDigit) }?.replace(transcriptLineBreak, " ")
internal fun transcriptSpeakerPrefix(name: String): String = name.replace('：', ':').replace(transcriptLineBreak, " ")

internal fun audioPublication(clip: JSONObject, utterances: List<JSONObject>, zone: ZoneId,
    speakerLabel: (String) -> String): AudioPublication? {
    val start = clip.getLong("start")
    // The hub reconstructs every clock time with the offset at the start of this clip.
    val offset = zone.rules.getOffset(Instant.ofEpochMilli(start))
    val body = utterances.mapNotNull { utterance ->
        // Recognition of noise often yields only punctuation such as "。"; it says nothing, so it gets no line.
        val text = publishedUtteranceText(utterance) ?: return@mapNotNull null
        val at = start + utterance.getInt("start") * 1000L / SAMPLE_RATE
        val clock = Instant.ofEpochMilli(at).atOffset(offset).format(transcriptClock)
        val label = transcriptSpeakerPrefix(speakerLabel(utterance.getString("speaker")))
        "[$clock] $label：$text"
    }.joinToString("\n")
    if (body.isEmpty()) return null
    return AudioPublication(clip.getString("id"), body, start,
        start + clip.getInt("samples") * 1000L / SAMPLE_RATE, offset)
}

internal fun microphoneClip(clip: JSONObject): Boolean =
    clip.optString("origin", "microphone") == "microphone"

/** Two passes: find voices in ALL retained clips before authorizing ASR for any conversation. */
internal class AudioProcessor(private val store: AudioStore, private val lock: Any,
    private val speech: SpeechEngine, private val macVoiceprint: MacVoiceprint? = null,
    private val journal: (OperationJournal.() -> Unit) -> Unit = {},
) {
    /** publish must return the existing record ID on a duplicate clipId; null means rejected/tombstoned. */
    fun drain(
        allowed: () -> Boolean,
        skipConversation: (String) -> Boolean = { false },
        onManualStatus: (String, ManualTranscriptionStatus?) -> Unit = { _, _ -> },
        publish: (AudioPublication) -> String?,
    ) {
        val ledger = AudioLedger(store)
        val clips = synchronized(lock) {
            ledger.prepare()
            store.clips().filter { microphoneClip(it) && store.exists(it.getString("id")) }.sortedBy { it.getLong("start") }
        }
        synchronized(lock) {
            journal {
                for (clip in clips) {
                    val id = clip.getString("id")
                    val utterances = clip.getJSONArray("utterances").objects()
                    if (utterances.isNotEmpty() && utterances.all { it.optBoolean("done") }) {
                        audioFinished(id, if (utterances.any { it.has("record") }) AudioOperationResult.RECOVERED
                            else AudioOperationResult.UNKNOWN)
                    } else if (clip.has("operationScope")) {
                        // The encrypted clip can survive a process death before the Vault records its capture.
                        audioCaptured(id, clip.getInt("samples") * 1000L / SAMPLE_RATE,
                            clip.getString("operationScope"), clip.getLong("capturedAt"), recovering = true)
                    }
                }
            }
        }
        val analyzed = try { analyze(clips, ledger, allowed) } finally { speech.finishAnalysis() }
        if (!analyzed) return
        try {
            publishTranscripts(clips, ledger, allowed, skipConversation, onManualStatus, publish)
        } finally {
            speech.finishTranscription()
        }
    }

    private fun analyze(clips: List<JSONObject>, ledger: AudioLedger, allowed: () -> Boolean): Boolean {
        for (clip in clips) {
            if (!allowed()) return false
            if (clip.getBoolean("analyzed")) {
                // Clips analyzed before silent audio was dropped at analysis time.
                if (clip.getJSONArray("utterances").length() == 0) synchronized(lock) {
                    if (store.exists(clip.getString("id"))) store.discard(clip.getString("id"))
                }
                continue
            }
            val id = clip.getString("id")
            journal { audioAttempt(id) }
            try {
                val pcm = synchronized(lock) { if (store.exists(id)) store.pcm(id) else null } ?: continue
                val spans = try { speech.segments(pcm) } finally { pcm.fill(0f) }
                try {
                    synchronized(lock) {
                        if (!allowed() || !store.exists(id)) {
                            journal { audioInterrupted(id) }
                            return false
                        }
                        // Only conversations with a voice are worth keeping; silence never waits out the retention period.
                        if (spans.isEmpty()) {
                            store.discard(id)
                            journal { audioFinished(id, AudioOperationResult.SKIPPED) }
                            return@synchronized
                        }
                        val utterances = JSONArray()
                        val voices = mutableSetOf<JSONObject>()
                        for (span in spans) {
                            require(span.start >= 0 && span.start + span.samples.size <= clip.getInt("samples"))
                            val speaker = ledger.assign(span.vector, span.samples.size.toDouble() / SAMPLE_RATE)
                            voices += speaker
                            // No per-utterance voiceprint: nothing reads it, and at ~2.7 KB per line it was 94% of
                            // every clip's metadata and of index load time (2026-12-07, 7274 clips on a real phone).
                            utterances.put(JSONObject().put("start", span.start).put("length", span.samples.size)
                                .put("speaker", speaker.getString("id")).put("done", false))
                        }
                        clip.put("utterances", utterances).put("analyzed", true)
                        ledger.prepare(listOf(clip), voices)
                    }
                } finally { spans.forEach { it.samples.fill(0f) } }
            } catch (error: Exception) {
                journal { audioFailure(id, localOperationFailure(error)) }
                throw error
            }
        }
        return true
    }

    private fun publishTranscripts(
        clips: List<JSONObject>,
        ledger: AudioLedger,
        allowed: () -> Boolean,
        skipConversation: (String) -> Boolean,
        onManualStatus: (String, ManualTranscriptionStatus?) -> Unit,
        publish: (AudioPublication) -> String?,
    ) {
        // Without a "me" voice and without any pending user-confirmed clips nothing is eligible; skip the pass.
        val (voice, hasConfirmed) = synchronized(lock) { ledger.meVoice(macVoiceprint) to ledger.hasPendingConfirmedClips() }
        if (voice == null && !hasConfirmed) return
        val presence = mutableMapOf<String, Boolean>()
        fun eligible(clip: JSONObject): Boolean {
            val conv = clip.optString("conversation")
            if (conv.isNotEmpty() && skipConversation(conv)) return false
            return ledger.eligible(clip, allowed(), macVoiceprint, voice, presence)
        }
        for (clip in clips) {
            if (!allowed()) return
            val id = clip.getString("id")
            val utterances = clip.getJSONArray("utterances").objects()
            if (utterances.all { it.optBoolean("done") }) continue
            val convId = clip.optString("conversation")
            val (canProcess, isManual) = synchronized(lock) { eligible(clip) to ledger.isClipConfirmed(clip) }
            if (!canProcess) continue
            if (isManual && convId.isNotEmpty()) onManualStatus(convId, ManualTranscriptionStatus.RUNNING)
            journal { audioAttempt(id) }
            val stillPendingManual = try {
                publishClip(clip, utterances, ledger, convId, isManual, allowed, skipConversation, ::eligible, publish) ?: return
            } catch (error: Exception) {
                journal { audioFailure(id, localOperationFailure(error)) }
                throw error
            }
            if (isManual && convId.isNotEmpty() && !stillPendingManual) {
                onManualStatus(convId, null)
            }
        }
    }

    private fun publishClip(
        clip: JSONObject, utterances: List<JSONObject>, ledger: AudioLedger, convId: String, isManual: Boolean,
        allowed: () -> Boolean, skipConversation: (String) -> Boolean, eligible: (JSONObject) -> Boolean,
        publish: (AudioPublication) -> String?,
    ): Boolean? {
        val id = clip.getString("id")
        fun interrupted(): Boolean? {
            journal { audioInterrupted(id) }
            return null
        }
        if (!clip.optBoolean("textPrepared")) {
            val pcm = synchronized(lock) {
                if (store.exists(id)) store.pcm(id) else null
            } ?: return true // The retained clip disappeared; leave the existing manual status alone.
            val texts = try {
                utterances.map { u ->
                    if (!allowed() || (convId.isNotEmpty() && skipConversation(convId))) return interrupted()
                    val samples = pcm.copyOfRange(u.getInt("start"), u.getInt("start") + u.getInt("length"))
                    try { Secrets.redact(speech.transcribe(samples)).text } finally { samples.fill(0f) }
                }
            } finally { pcm.fill(0f) }
            synchronized(lock) {
                if (!eligible(clip)) return interrupted()
                utterances.zip(texts).forEach { (u, text) -> u.put("text", text) }
                clip.put("textPrepared", true); store.saveClip(clip)
            }
        }
        return synchronized(lock) {
            if (!eligible(clip)) return interrupted()
            val publication = audioPublication(clip, utterances, ZoneId.systemDefault()) { ledger.transcriptLabel(clip, it, macVoiceprint) }
            val record = publication?.let(publish)
            if (record != null) ledger.persistTranscript(clip, record)
            utterances.forEach { u ->
                if (record != null) u.put("record", record)
                u.remove("text")
                u.put("done", true)
            }
            store.save(clip)
            journal {
                audioFinished(id, when {
                    record != null -> AudioOperationResult.PUBLISHED
                    publication == null -> AudioOperationResult.SKIPPED
                    else -> AudioOperationResult.WITHDRAWN
                })
            }
            isManual && convId.isNotEmpty() && convId in ledger.pendingConfirmedConversationIds()
        }
    }
}
