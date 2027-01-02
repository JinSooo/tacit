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
import java.util.ArrayDeque

internal interface SpeechEngine {
    fun segments(pcm: FloatArray): List<VoiceSegment>
    fun detector(): SpeechDetector? = null
    fun embedding(samples: FloatArray): FloatArray? = null
    /** Inclusive sample offsets in the original block. Occupied spans include rejected speech and continuations. */
    fun quietReplies(samples: FloatArray, occupied: List<IntRange>): List<IntRange> = emptyList()
    fun transcribe(samples: FloatArray): String
    fun recognize(samples: FloatArray): SpeechRecognition = SpeechRecognition(transcribe(samples))
    /** For audio that may not leave the phone yet. An engine that uploads must override this. */
    fun recognizeOnDevice(samples: FloatArray): SpeechRecognition = recognize(samples)
    /** Explicit selections use the chosen local model. Own-word previews stay on the fast path. */
    fun recognizeSelectedOnDevice(samples: FloatArray): SpeechRecognition = recognizeOnDevice(samples)
    fun finishAnalysis() = Unit
    fun finishTranscription() = Unit
}
internal data class AudioPublication(val clipId: String,
    val body: String, val start: Long, val end: Long, val offset: ZoneOffset, val conversationScene: String? = null,
    val freshMicrophone: Boolean = false)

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
    var endSample = clip.getInt("samples")
    val body = utterances.mapNotNull { utterance ->
        // Recognition of noise often yields only punctuation such as "。"; it says nothing, so it gets no line.
        val text = publishedUtteranceText(utterance) ?: return@mapNotNull null
        val from = utterance.getInt("start")
        if (utterance.has("nextAudio")) endSample = maxOf(endSample, from + utterance.spokenSamples())
        val at = start + from * 1000L / SAMPLE_RATE
        val clock = Instant.ofEpochMilli(at).atOffset(offset).format(transcriptClock)
        val label = transcriptSpeakerPrefix(speakerLabel(utterance.getString("speaker")))
        "[$clock] $label：$text"
    }.joinToString("\n")
    if (body.isEmpty()) return null
    return AudioPublication(clip.getString("id"), body, start,
        start + endSample * 1000L / SAMPLE_RATE, offset, clip.optString("conversation").takeIf(String::isNotEmpty),
        microphoneClip(clip) && clip.optString("captureRun").isNotEmpty())
}

internal fun microphoneClip(clip: JSONObject): Boolean =
    clip.optString("origin", "microphone") == "microphone"

internal data class DeferredAudioAnalysis(val clipId: String, val deadline: Long)

/** Two passes: find voices in ALL retained clips before authorizing ASR for any conversation. */
internal class AudioProcessor(private val store: AudioStore, private val lock: Any,
    private val speech: SpeechEngine, private val voiceprint: Voiceprint? = null,
    private val journal: (OperationJournal.() -> Unit) -> Unit = {},
    private val onClipFailure: (retryable: Boolean) -> Unit = {},
    private val transcribing: (String?) -> Unit = {},
    private val pendingWrites: PendingAudioWrites? = null,
    private val retentionDays: () -> Int = { 0 },
    private val clock: () -> Long = System::currentTimeMillis,
) {
    // A long-running drain can cross the normal deadline before the next scheduled prune.
    private fun processingOpen(clip: JSONObject) = !clip.playbackOnly() &&
        (clip.keptGroup() == null || !AudioPolicy.expired(clip.getLong("start"), clock(), retentionDays()))

    /** publish must return the existing record ID on a duplicate clipId; null means rejected/tombstoned. */
    fun drain(
        allowed: () -> Boolean,
        skipConversation: (String) -> Boolean = { false },
        onManualStatus: (String, ManualTranscriptionStatus?) -> Unit = { _, _ -> },
        waitForNext: (JSONObject) -> Long? = { null },
        publish: (AudioPublication) -> String?,
    ): DeferredAudioAnalysis? {
        // A deletion can queue during initialization, before the processor's policy snapshot.
        if (pendingWrites?.hasQueuedDeletion == true) return null
        val ledger = AudioLedger(store)
        val clips = synchronized(lock) {
            ledger.prepare()
            store.clips().filter { clip ->
                if (!microphoneClip(clip) || !processingOpen(clip) || !store.exists(clip.audioClipId())) return@filter false
                // A completed single-line cut leaves only a silent block. It has no neighbouring owners.
                if (clip.isQuietReply() && clip.optBoolean("segmentSplit") && clip.getBoolean("analyzed") &&
                    clip.getJSONArray("utterances").length() == 0) {
                    if (allowed()) store.discard(clip.audioClipId())
                    return@filter false
                }
                true
            }.sortedBy { it.getLong("start") }
        }
        synchronized(lock) {
            // Work left active by a prior aborted drain cannot be charged as continuous inference.
            for (clip in clips) {
                when (clip.audioStage()) {
                    AudioStage.ANALYSIS, AudioStage.TRANSCRIPTION -> clip.moveAudioStage(AudioStage.QUEUE, clock(), interrupted = true)
                    AudioStage.NO_MODEL, AudioStage.MODEL_PREPARATION -> clip.moveAudioStage(AudioStage.QUEUE, clock())
                    else -> Unit
                }
            }
            journal {
                for (clip in clips) {
                    val id = clip.getString("id")
                    val utterances = clip.getJSONArray("utterances").objects()
                    if (utterances.isEmpty() && clip.optBoolean("analyzed")) {
                        // A retained tail belongs to the previous clip. saveAnalysis already skipped
                        // this clip's own work, even if the process stopped before logging the result.
                        audioFinished(id, AudioOperationResult.SKIPPED)
                    } else if (utterances.isNotEmpty() && utterances.all { it.optBoolean("done") }) {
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
        // Both passes use the same clip IDs. Analysis updates their utterances in place.
        val byId = clips.associateBy { it.audioClipId() }
        val analysis = try {
            // Extracted replies can fall between two capture blocks in file order. They are never VAD input.
            analyze(clips.filterNot { it.isQuietReply() }, byId, ledger, allowed, waitForNext)
        } finally { speech.finishAnalysis() }
        if (!allowed()) return null
        try {
            publishTranscripts(clips, byId, ledger, allowed, skipConversation, onManualStatus, publish)
        } finally {
            speech.finishTranscription()
        }
        return analysis
    }

    private data class AnalyzedVoice(val start: Int, val length: Int, val vector: FloatArray,
        val tail: AudioContinuation? = null, val lead: Int = 0)

    private fun beginAttempt(clip: JSONObject) {
        // Persist one new recording between clips without restarting analysis or starving ASR.
        pendingWrites?.saveOne()
        synchronized(lock) {
            if (!processingOpen(clip) || !store.exists(clip.audioClipId())) return
            val now = clock()
            clip.moveAudioStage(if (clip.getBoolean("analyzed")) AudioStage.TRANSCRIPTION else AudioStage.ANALYSIS, now)
            clip.put(AUDIO_LAST_ATTEMPT, now)
            store.saveClip(clip)
        }
        journal { audioAttempt(clip.audioClipId()) }
    }

    private fun recordFailure(clip: JSONObject, ledger: AudioLedger, error: Exception) {
        val id = clip.audioClipId()
        journal { audioFailure(id, localOperationFailure(error)) }
        synchronized(lock) {
            if (isAudioEnvironmentFailure(error)) {
                waitStage(clip, AudioStage.RETRY)
                throw error
            }
            if (!store.exists(id)) return
            clip.moveAudioStage(AudioStage.RETRY, clock())
            ledger.recordAudioFailure(clip)
            onClipFailure(clip.canAttemptAudio())
        }
    }

    private fun readPcm(clip: JSONObject, decoded: FloatArray? = null): FloatArray? = synchronized(lock) {
        val id = clip.audioClipId()
        if (!processingOpen(clip) || !store.exists(id)) return@synchronized null
        (decoded ?: store.pcm(id)).also {
            if (it.size != clip.getInt("samples")) {
                it.fill(0f)
                throw CorruptAudioFile()
            }
        }
    }

    private fun previousMetadataUnavailable(clip: JSONObject, byId: Map<String, JSONObject>): Boolean =
        clip.audioContinuation("previousAudio")?.clipId?.let { it !in byId && store.hasStoredPcm(it) } == true

    private fun analyze(clips: List<JSONObject>, byId: Map<String, JSONObject>, ledger: AudioLedger,
        allowed: () -> Boolean, waitForNext: (JSONObject) -> Long?): DeferredAudioAnalysis? {
        var index = 0
        while (index < clips.size) {
            val clip = clips[index]
            // Finished clips are still boundaries and possible continuation owners. Walking past
            // them does not need a settings read. Recheck before any cleanup or analysis.
            if (!clip.canAttemptAudio() || clip.getBoolean("analyzed") && clip.getJSONArray("utterances").length() > 0) {
                index++
                continue
            }
            if (!allowed()) return null
            val id = clip.audioClipId()
            if (clip.getBoolean("analyzed")) {
                // Empty legacy clips and orphaned continuation-only clips have no speech to keep.
                synchronized(lock) {
                    if (store.exists(id) && !previousMetadataUnavailable(clip, byId) &&
                        clip.continuationOwner(byId)?.audioClipId()?.let(store::hasStoredPcm) != true) {
                        store.discard(id)
                    }
                }
                index++
                continue
            }
            var end = index + 1
            while (end < clips.size && clips[end].canAttemptAudio() && !clips[end].getBoolean("analyzed") &&
                continuousAudio(clips[end - 1], clips[end])) end++
            // Only a sentence still being spoken at the end can run on into the next file.
            val last = clips[end - 1]
            val wait = if (end == clips.size) waitForNext(last) else null
            val quiet = if (wait != null) quietTail(last) else null
            val deferred = if (wait != null && quiet == null) DeferredAudioAnalysis(last.audioClipId(), wait) else null
            if (deferred != null) waitStage(clips[end - 1], AudioStage.NEXT_CLIP)
            if (deferred?.clipId == id) return deferred
            // Reuse only an immediately consumed block. Never retain a later block while
            // processing a backlog, or carry decrypted audio across analysis passes.
            val probed = if (end == index + 1) quiet else { quiet?.fill(0f); null }
            val skipThrough = try {
                val detector = if (clip.has("captureRun")) speech.detector() else null
                if (detector == null) {
                    analyzeSingle(clip, ledger, allowed)
                    index++
                    continue
                }
                StreamingSpeech(detector).use { stream ->
                    analyzeRun(clips.subList(index, end), byId, ledger, allowed, stream, deferred, probed)
                }
            } finally {
                probed?.fill(0f)
            }
            if (skipThrough != null) {
                index += skipThrough + 1
                continue
            }
            if (deferred != null) return deferred
            index = end
        }
        return null
    }

    /** A failure here keeps the old wait. The analysis itself meets and records the same failure later. */
    private fun quietTail(clip: JSONObject): FloatArray? {
        val pcm = try { readPcm(clip) } catch (_: Exception) { null } ?: return null
        var quiet = false
        try {
            quiet = speech.detector()?.endsQuietly(pcm) == true &&
                !(clip.reviewQuietReplies() && pcm.mayEndMidReply())
            return if (quiet) pcm else null
        } catch (_: Exception) {
            return null
        } finally {
            if (!quiet) pcm.fill(0f)
        }
    }

    private fun analyzeSingle(clip: JSONObject, ledger: AudioLedger, allowed: () -> Boolean) {
        val id = clip.audioClipId()
        beginAttempt(clip)
        val analysis = AnalysisClip(clip, 0)
        val quiet = try {
            val pcm = readPcm(clip) ?: return
            try {
                val spans = speech.segments(pcm)
                try {
                    for (span in spans) {
                        analysis.voices += AnalyzedVoice(span.start, span.samples.size, span.vector)
                        analysis.occupied += span.start until span.start + span.samples.size
                    }
                    if (clip.reviewQuietReplies() && allowed()) reviewQuietBlock(pcm, analysis)
                    else emptyList()
                } finally { spans.forEach { it.samples.fill(0f) } }
            } finally { pcm.fill(0f) }
        } catch (error: Exception) {
            recordFailure(clip, ledger, error)
            return
        }
        synchronized(lock) {
            if (!allowed() || !processingOpen(clip) || !store.exists(id)) journal { audioInterrupted(id) }
            else saveAnalysis(clip, analysis.voices, ledger, quiet = quiet)
        }
    }

    private data class AnalysisClip(val clip: JSONObject, val start: Long) {
        val id = clip.audioClipId()
        val end = start + clip.getInt("samples")
        val voices = mutableListOf<AnalyzedVoice>()
        val occupied = mutableListOf<IntRange>().apply {
            clip.audioContinuation("previousAudio")?.let { add(0 until it.samples) }
            clip.quietPrefix().takeIf { it > 0 }?.let { add(0 until it) }
        }
        var reviewPcm: FloatArray? = null
        var lookAhead = 0
        var outgoing: AudioContinuation? = null

        fun reviewLimit(next: AnalysisClip?): Int {
            if (next == null || lookAhead == 0 || occupied.any { it.last >= end - start - 1 }) return 0
            return minOf(lookAhead, next.occupied.minOfOrNull { it.first } ?: lookAhead)
        }
    }

    private class EmbeddingFailure(val owner: JSONObject, val error: Exception) : Exception(error)

    private fun reviewQuietBlock(pcm: FloatArray, owner: AnalysisClip): List<IntRange> {
        if (pcm.indices in owner.occupied) return emptyList()
        return speech.reviewQuietBlock(pcm, owner.occupied).filterNot { reply ->
            val i = owner.voices.indexOfFirst { it.start == reply.last + 1 }
            val voice = owner.voices.getOrNull(i) ?: return@filterNot false
            if (!pcm.joinsSpeech(reply, voice.start until voice.start + voice.length)) return@filterNot false
            owner.voices[i] = voice.copy(lead = reply.count())
            true
        }
    }

    private fun analyzeRun(
        clips: List<JSONObject>, byId: Map<String, JSONObject>, ledger: AudioLedger, allowed: () -> Boolean,
        stream: StreamingSpeech, deferred: DeferredAudioAnalysis?, probed: FloatArray?,
    ): Int? {
        val pending = ArrayDeque<AnalysisClip>()
        // The successor's prefix is staged before the owner commits. A restart before that
        // commit replays both files, while a finalized or deleted owner never yields a second ASR.
        val previous = clips.first().audioContinuation("previousAudio")
        val from = previous?.samples ?: 0
        var start = -from.toLong()
        val onSpeech: (DetectedSpeech) -> Unit = onSpeech@{ span ->
            val owner = pending.firstOrNull { span.start in it.start until it.end } ?: return@onSpeech
            val inFile = minOf(span.samples.size.toLong(), owner.end - span.start).toInt()
            val extra = span.samples.size - inFile
            val startSample = (span.start - owner.start).toInt()
            // Do this BEFORE embedding. A span filtered as music may not return as a quiet reply.
            owner.occupied += startSample until startSample + inFile
            // Its own analysis still waits, but this prefix is already off limits to the previous file.
            if (owner.id == deferred?.clipId) return@onSpeech
            val tail = if (extra == 0) null else {
                val next = pending.first { it.start == owner.end }
                require(extra <= next.end - next.start)
                next.occupied += 0 until extra
                AudioContinuation(next.id, extra).also { owner.outgoing = it }
            }
            val vector = try { speech.embedding(span.samples) } catch (error: Exception) {
                throw EmbeddingFailure(owner.clip, error)
            } ?: return@onSpeech
            owner.voices += AnalyzedVoice(startSample, inFile, vector, tail)
        }

        fun review(owner: AnalysisClip, successor: AnalysisClip?, settled: Long): List<IntRange> {
            val pcm = owner.reviewPcm ?: return emptyList()
            if (!allowed()) return emptyList()
            val limit = owner.reviewLimit(successor)
            val count = minOf(limit.toLong(), settled - owner.end).toInt()
            if (count <= 0 || successor == null) return reviewQuietBlock(pcm, owner)
            // Never run the optional pass on a prefix that can still become ordinary speech.
            val right = checkNotNull(successor.reviewPcm)
            val probe = pcm.copyOf(pcm.size + count)
            try {
                right.copyInto(probe, pcm.size, 0, count)
                return reviewQuietBlock(probe, owner).filter { reply ->
                    // Only a settled reply that starts in this file can move. Even if
                    // ordinary speech starts immediately after it, the next file alone
                    // cannot recover this onset. Keep it independently selectable. A
                    // lead wholly within one file still follows reviewQuietBlock.
                    reply.first < pcm.size && (reply.last < probe.lastIndex || count == limit)
                }
            } finally { probe.fill(0f) }
        }

        fun finishClip(owner: AnalysisClip, settled: Long = Long.MAX_VALUE): Boolean {
            val successor = pending.peekFirst()
            val quiet = try {
                review(owner, successor, settled)
            } catch (error: Exception) {
                recordFailure(owner.clip, ledger, error)
                return false
            } finally { owner.reviewPcm?.fill(0f) }
            val moved = (quiet.lastOrNull()?.last ?: -1) + 1 - owner.clip.getInt("samples")
            val across = if (moved > 0) checkNotNull(successor) else null
            synchronized(lock) {
                val next = owner.outgoing?.let { byId.getValue(it.clipId) }
                if (!allowed() || !processingOpen(owner.clip) || !store.exists(owner.id) ||
                    next?.let { !processingOpen(it) || !store.exists(it.audioClipId()) } == true ||
                    across != null && (pendingWrites?.hasQueuedDeletion == true || !store.exists(across.id) ||
                        store.clip(owner.id) !== owner.clip || store.clip(across.id) !== across.clip ||
                        !owner.clip.canShareQuietBoundary(across.clip))) {
                    journal { audioInterrupted(owner.id) }
                    return false
                }
                if (next != null) {
                    next.put("previousAudio", AudioContinuation(owner.id, owner.outgoing!!.samples).json())
                    store.saveClip(next)
                }
                val incoming = owner.clip.continuationOwner(byId)?.takeIf { store.exists(it.audioClipId()) }
                saveAnalysis(owner.clip, owner.voices, ledger, incoming, previousMetadataUnavailable(owner.clip, byId),
                    quiet, across?.clip)
                if (across != null) {
                    // The active stream already consumed the settled prefix. The later review must see
                    // the same exclusive ownership as a restart reading the replacement ciphertext.
                    checkNotNull(across.reviewPcm).fill(0f, 0, moved)
                    across.occupied += 0 until moved
                }
                return true
            }
        }

        // Catch detector and embedding failures here, with clip commits outside the detection boundary.
        fun detect(current: AnalysisClip, block: () -> Unit): Boolean = try {
            block()
            true
        } catch (failure: EmbeddingFailure) {
            recordFailure(failure.owner, ledger, failure.error)
            false
        } catch (error: Exception) {
            if (current.id == deferred?.clipId) beginAttempt(current.clip)
            recordFailure(current.clip, ledger, error)
            false
        }

        fun finishPending(): Boolean {
            val current = pending.peekLast() ?: return true
            if (!detect(current) { stream.finish(onSpeech) }) return false
            while (pending.isNotEmpty()) if (!finishClip(pending.removeFirst())) break
            return true
        }

        try {
            for ((index, clip) in clips.withIndex()) {
                if (!allowed()) return null
                val current = AnalysisClip(clip, start)
                val keepWaiting = current.id == deferred?.clipId
                if (keepWaiting && pending.isEmpty()) return null
                if (!keepWaiting) beginAttempt(clip)
                val pcm = try { readPcm(clip, probed) } catch (error: Exception) {
                    if (keepWaiting) beginAttempt(clip)
                    recordFailure(clip, ledger, error)
                    // Flush usable speech up to the damaged file and restart the detector past the gap.
                    return if (finishPending()) index else clips.lastIndex
                } ?: return null
                val prior = pending.peekLast()
                pending.addLast(current)
                if (clip.reviewQuietReplies()) {
                    current.reviewPcm = pcm
                    if (prior?.reviewPcm?.quietEdge(atEnd = true) == true && pcm.quietEdge(atEnd = false) &&
                        prior.clip.canShareQuietBoundary(clip)) {
                        prior.lookAhead = minOf(QUIET_LOOKAHEAD, pcm.size)
                    }
                }
                start = current.end
                try {
                    var offset = if (index == 0) from else 0
                    while (offset < pcm.size) {
                        val until = minOf(offset + SAMPLE_RATE / 4, pcm.size)
                        // An unsettled successor must be replayed with its owner in the next drain.
                        if (!detect(current) { stream.accept(pcm, offset, until, onSpeech) }) return clips.lastIndex
                        offset = until
                        while (pending.peekFirst()?.let { it.end <= stream.settledBefore } == true) {
                            val front = pending.first
                            val needed = front.reviewLimit(pending.elementAtOrNull(1))
                            if (front.end + needed > stream.settledBefore && !(keepWaiting && offset == pcm.size)) break
                            if (!finishClip(pending.removeFirst(), stream.settledBefore)) return null
                        }
                        if (keepWaiting && pending.first === current) return null
                    }
                    if (index == clips.lastIndex && !keepWaiting && !finishPending()) return clips.lastIndex
                } finally { if (current.reviewPcm == null && pcm !== probed) pcm.fill(0f) }
            }
            return null
        } finally {
            // An interrupted or deferred run can still own decrypted blocks in the VAD lookback window.
            pending.forEach { it.reviewPcm?.fill(0f) }
        }
    }

    private fun saveAnalysis(clip: JSONObject, spans: List<AnalyzedVoice>, ledger: AudioLedger,
        incoming: JSONObject? = null, keepIfEmpty: Boolean = false, quiet: List<IntRange> = emptyList(),
        quietNext: JSONObject? = null) {
        val id = clip.audioClipId()
        val ordinary = spans.isNotEmpty() || incoming != null || keepIfEmpty
        val retainSource = ordinary || clip.keptGroup() != null
        // Without this explicit choice an empty block would be discarded now. Keep it local,
        // never as an extra source for backup, model work or voice matching.
        if (!ordinary && retainSource) clip.put(PLAYBACK_ONLY, true)
        if (!retainSource && quiet.isEmpty()) {
            store.discard(id)
            journal { audioFinished(id, AudioOperationResult.SKIPPED) }
            return
        }
        val utterances = JSONArray()
        val voices = mutableSetOf<JSONObject>()
        for (span in spans) {
            require(span.start >= 0 && span.start + span.length <= clip.getInt("samples"))
            val samples = span.length + (span.tail?.samples ?: 0)
            val speaker = ledger.assign(span.vector, samples.toDouble() / SAMPLE_RATE)
            voices += speaker
            // No per-utterance voiceprint: nothing reads it, and at ~2.7 KB per line it was 94% of
            // every clip's metadata and of index load time (2026-12-07, 7274 clips on a real phone).
            utterances.put(JSONObject().put("start", span.start - span.lead).put("length", span.length + span.lead)
                .apply { if (span.lead > 0) put(QUIET_LEAD, span.lead) }
                .put("speaker", speaker.getString("id"))
                .put("done", false).apply { span.tail?.let { put("nextAudio", it.json()) } })
        }
        clip.put("utterances", utterances).put("analyzed", true)
        clip.moveAudioStage(if (spans.isEmpty()) AudioStage.NO_TEXT else AudioStage.QUEUE, clock())
        clearAudioFailure(clip)
        if (incoming != null) clip.put("conversation", incoming.getString("conversation"))
        ledger.saveAnalysis(clip, voices, quiet, retainSource, quietNext)
        if (spans.isEmpty()) journal { audioFinished(id, AudioOperationResult.SKIPPED) }
    }

    private fun waitStage(clip: JSONObject, stage: AudioStage, at: Long = clock()) = synchronized(lock) {
        // Extra timing writes must never prevent a later eligible clip from being transcribed.
        if (clip.moveAudioStage(stage, at) && store.exists(clip.audioClipId())) {
            try { store.saveClip(clip) } catch (_: Exception) { /* diagnostic-only */ }
        }
    }

    private fun publishTranscripts(
        clips: List<JSONObject>,
        byId: Map<String, JSONObject>,
        ledger: AudioLedger,
        allowed: () -> Boolean,
        skipConversation: (String) -> Boolean,
        onManualStatus: (String, ManualTranscriptionStatus?) -> Unit,
        publish: (AudioPublication) -> String?,
    ) {
        // Later eligible clips can spend minutes behind the first one. Charge that to the queue,
        // not to waiting for a voice or for the user to answer a prompt.
        val readyAt = clock()
        val batch = synchronized(lock) { ledger.TranscriptionBatch(voiceprint, processingOpen = ::processingOpen) }
        val waiting = if (batch.voice != null) AudioStage.PRESENCE else synchronized(lock) {
            val candidates = store.speakers().filterNot { it.optBoolean("ignored") }.filter {
                it.optString("name").isNotEmpty() || AudioPolicy.candidate(
                    it.getJSONArray("conversations").length(), it.getDouble("seconds"))
            }.mapTo(hashSetOf()) { it.getString("id") }
            val playable = candidates.isNotEmpty() && clips.any { clip ->
                clip.getJSONArray("utterances").objects().any { it.getString("speaker") in candidates }
            }
            if (playable) AudioStage.CONFIRMATION else AudioStage.VOICE_SAMPLE
        }
        fun tail(clip: JSONObject, utterance: JSONObject): AudioContinuation? =
            retainedContinuation(clip, utterance, byId) { id ->
                byId[id]?.let(::processingOpen) == true && store.exists(id)
            }
        fun eligible(clip: JSONObject): Boolean {
            val conv = clip.optString("conversation")
            if (conv.isNotEmpty() && skipConversation(conv)) return false
            // The queue can outlive a reply's retention period, even within a single drain.
            val selectedOnset = clip.optBoolean("selectedLead") ||
                (clip.getJSONArray("utterances").objects().any { it.has(QUIET_LEAD) } && ledger.isClipConfirmed(clip))
            if ((clip.isQuietReply() || selectedOnset) &&
                AudioPolicy.expired(clip.getLong("start"), clock(), retentionDays())) return false
            return batch.eligible(clip, allowed())
        }
        // Persist gate changes before the first slow or failing ASR. If this drain aborts, later
        // clips were already eligible, and must not accrue more time waiting for human consent.
        // This queue is never an authorization: recheck before reading audio and before publishing.
        val ready = ArrayList<JSONObject>()
        val belowGate = ArrayList<JSONObject>()
        for (clip in clips) {
            if (!clip.canAttemptAudio()) continue
            val rows = clip.getJSONArray("utterances")
            if ((0 until rows.length()).all { rows.getJSONObject(it).optBoolean("done") }) continue
            // A temporarily hidden continuation can still belong to an unselected
            // sentence. Wait for the delete to settle before deciding it was lost.
            if (store.deletingClips.isNotEmpty() &&
                rows.objects().any { it.audioContinuation()?.clipId in store.deletingClips }) continue
            if (!allowed()) return
            val conv = clip.optString("conversation")
            if (conv.isNotEmpty() && skipConversation(conv)) continue
            if (synchronized(lock) { batch.candidate(clip, allowed()) }) {
                waitStage(clip, AudioStage.QUEUE, readyAt)
                ready += clip
            } else if (!clip.isQuietReply() && allowed() && clip.getBoolean("analyzed") && !skipConversation(conv)) {
                waitStage(clip, waiting, readyAt)
                belowGate += clip
            }
        }
        for (clip in ready) {
            if (!allowed()) return
            val id = clip.getString("id")
            val utterances = clip.getJSONArray("utterances").objects()
            val convId = clip.optString("conversation")
            val (canProcess, isManual) = synchronized(lock) {
                eligible(clip) to ledger.isClipConfirmed(clip)
            }
            if (!canProcess) continue
            val showStatus = convId.isNotEmpty() && (isManual || clip.audioRetryExhausted())
            if (showStatus) onManualStatus(convId, ManualTranscriptionStatus.RUNNING)
            try {
                transcribing(convId)
                beginAttempt(clip)
                val prepared = clip.optBoolean("textPrepared")
                val includeLead = isManual && utterances.any { it.has(QUIET_LEAD) }
                fun stillEligible(item: JSONObject) = eligible(item) &&
                    (!(includeLead || item.optBoolean("selectedLead")) || ledger.isClipConfirmed(item))
                val texts = try {
                    if (prepared) null else transcribeClip(clip, utterances, includeLead,
                        { if (clip.isQuietReply() || includeLead || clip.keptGroup() != null)
                            synchronized(lock) { stillEligible(clip) } else allowed() },
                        { convId.isNotEmpty() && skipConversation(convId) }, { tail(clip, it) })
                } catch (error: Exception) {
                    recordFailure(clip, ledger, error)
                    continue
                }
                try {
                    if ((!prepared && texts == null) ||
                        !publishClip(clip, utterances, texts, batch, ::stillEligible, { tail(clip, it) }, publish)) {
                        journal { audioInterrupted(id) }
                        if (!allowed()) return
                    }
                } catch (error: Exception) {
                    // Publication and ledger writes are shared. A failure here leaves prepared text for retry.
                    waitStage(clip, AudioStage.RETRY)
                    journal { audioFailure(id, localOperationFailure(error)) }
                    throw error
                }
            } finally {
                transcribing(null)
                if (showStatus || clip.audioRetryExhausted()) {
                    val status = synchronized(lock) { ledger.pendingTranscriptionStatuses(convId)[convId] }
                    onManualStatus(convId, status)
                }
            }
        }
        draftOwnWords(belowGate, batch, allowed, skipConversation, ::tail)
    }

    /**
     * The gate protects other people's speech. What the user said themselves is recognized right away, on this
     * phone only, and shown only here: it is never a record. The whole conversation is still transcribed from its
     * audio once the gate opens. A draft leaves no stage, attempt or failure behind.
     */
    private fun draftOwnWords(clips: List<JSONObject>, batch: AudioLedger.TranscriptionBatch, allowed: () -> Boolean,
        skipConversation: (String) -> Boolean, retainedTail: (JSONObject, JSONObject) -> AudioContinuation?) {
        for (clip in clips.asReversed()) {
            try {
                draftOwnWords(clip, batch, {
                    allowed() && processingOpen(clip) && store.exists(clip.audioClipId()) && !skipConversation(clip.optString("conversation"))
                }, { retainedTail(clip, it) })
            } catch (error: Exception) {
                // A full disk or an interrupted recognizer would stop the next one too. A damaged file only costs itself.
                if (isAudioEnvironmentFailure(error)) return
            }
        }
    }

    private fun draftOwnWords(clip: JSONObject, batch: AudioLedger.TranscriptionBatch, current: () -> Boolean,
        retainedTail: (JSONObject) -> AudioContinuation?) {
        val mine = synchronized(lock) {
            if (!current()) return
            val (own, others) = clip.getJSONArray("utterances").objects().filterNot { it.optBoolean("done") }
                .partition { batch.isMine(it.getString("speaker")) }
            val outdated = others.filter { it.ownText() != null } +
                own.filter { it.ownTextTail() != null && retainedTail(it) == null }
            outdated.forEach { it.dropOwnText() }
            if (outdated.isNotEmpty()) store.saveClip(clip)
            own.filter { it.ownText() == null }
        }
        if (mine.isEmpty()) return
        val pcm = readPcm(clip) ?: return
        try {
            for (row in mine) {
                pendingWrites?.saveOne()
                val from = row.getInt("start")
                val (samples, tail) = synchronized(lock) {
                    if (!current()) return
                    val tail = retainedTail(row)
                    store.joinAudio(pcm, from + row.quietLead(), from + row.getInt("length"), tail) to tail
                }
                val text = try { Secrets.redact(speech.recognizeOnDevice(samples).text).text }
                catch (error: Exception) {
                    if (isAudioEnvironmentFailure(error)) throw error
                    // Nothing readable in this sentence. Keep that, so it is not decoded again with every new file.
                    ""
                } finally { samples.fill(0f) }
                synchronized(lock) {
                    if (!current() || tail != null && !store.exists(tail.clipId)) return
                    row.putOwnText(text, tail != null)
                    store.saveClip(clip)
                }
            }
        } finally { pcm.fill(0f) }
    }

    private data class RecognizedUtterance(val text: String, val primaryOnly: Boolean, val language: String?,
        val usedLead: Boolean)

    private fun transcribeClip(
        clip: JSONObject, utterances: List<JSONObject>, includeLead: Boolean, allowed: () -> Boolean,
        skipped: () -> Boolean, retainedTail: (JSONObject) -> AudioContinuation?,
    ): List<RecognizedUtterance>? {
        val pcm = synchronized(lock) {
            if ((clip.isQuietReply() || includeLead) && !allowed()) return null
            readPcm(clip)
        } ?: return null
        return try {
            utterances.map { u ->
                if (!allowed() || skipped()) return null
                pendingWrites?.saveOne()
                val from = u.getInt("start")
                val lead = u.quietLead()
                val useLead = includeLead && lead > 0
                val (samples, primaryOnly) = synchronized(lock) {
                    if (!allowed() || !store.exists(clip.audioClipId())) return null
                    val tail = retainedTail(u)
                    store.joinAudio(pcm, if (useLead) from else from + lead, from + u.getInt("length"), tail) to
                        (tail == null && u.has("nextAudio"))
                }
                try {
                    val result = if (clip.isQuietReply() || useLead) speech.decodeSelectedReply(samples)
                        else if (PHONE_RELISTEN_ENABLED) speech.recognize(samples)
                        else SpeechRecognition(speech.transcribe(samples))
                    RecognizedUtterance(Secrets.redact(result.text).text, primaryOnly, result.language, useLead)
                }
                finally { samples.fill(0f) }
            }
        } finally { pcm.fill(0f) }
    }

    private fun publishClip(
        clip: JSONObject, utterances: List<JSONObject>, texts: List<RecognizedUtterance>?,
        batch: AudioLedger.TranscriptionBatch, eligible: (JSONObject) -> Boolean,
        retainedTail: (JSONObject) -> AudioContinuation?, publish: (AudioPublication) -> String?,
    ): Boolean = synchronized(lock) {
        if (!eligible(clip)) return false
        if (texts != null) {
            utterances.zip(texts).forEach { (u, result) ->
                u.put("text", result.text)
                if (result.usedLead) clip.put("selectedLead", true)
                if (PHONE_RELISTEN_ENABLED && !clip.isQuietReply() && !u.has(QUIET_LEAD)) {
                    u.put("language", result.language ?: JSONObject.NULL)
                }
                if (result.primaryOnly) u.put("textFromPrimaryOnly", true)
            }
            clip.put("textPrepared", true)
            store.saveClip(clip)
        }
        // If the tail was already gone when ASR ran, its output only contains the retained primary PCM.
        // Prepared full text from before a file disappeared still follows the existing withdrawal rule.
        val withdrawn = utterances.filter {
            it.has("nextAudio") && !it.optBoolean("textFromPrimaryOnly") && retainedTail(it) == null
        }
        withdrawn.forEach { it.put("text", "") }
        val publication = audioPublication(clip, utterances, ZoneId.systemDefault(), batch.labelsFor(clip))
        if (publication != null && (clip.isQuietReply() || clip.optBoolean("selectedLead")) && !eligible(clip)) return false
        val record = publication?.let(publish)
        if (record != null) batch.addTranscript(clip, record)
        else {
            // False distinguishes a withdrawn result from an old completion of unknown cause.
            val noWords = publication == null && withdrawn.isEmpty() && utterances.isNotEmpty()
            if (clip.automaticCall() && noWords) clip.put("emptyCallText", true)
            else if (microphoneClip(clip) && clip.optString("meeting").isEmpty()) clip.put("emptyDailyText", noWords)
        }
        utterances.forEach { u ->
            if (record != null) u.put("record", record)
            u.remove("text")
            if (PHONE_RELISTEN_ENABLED) u.remove("language")
            u.remove("textFromPrimaryOnly")
            u.dropOwnText()
            u.put("done", true)
        }
        clearAudioFailure(clip)
        clip.moveAudioStage(if (record != null) AudioStage.PUBLISHED else AudioStage.NO_TEXT, clock())
        clip.remove("selectedLead")
        store.savePublication(clip, record)
        journal {
            audioFinished(clip.audioClipId(), when {
                record != null -> AudioOperationResult.PUBLISHED
                publication == null -> AudioOperationResult.SKIPPED
                else -> AudioOperationResult.WITHDRAWN
            })
        }
        true
    }
}
