package top.jinso.tacit.audio

import top.jinso.tacit.core.QUIET_REPLY_LABEL
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.core.SPEAKER_OTHER
import top.jinso.tacit.core.speakerNumber
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.audio.UntranscribedInfo.State
import top.jinso.tacit.R
import top.jinso.tacit.core.Secrets
import java.util.UUID

/** A stored voiceprint only claims a voice heard for at least this long, so one stray short span cannot pass. */
internal const val MAC_ME_MIN_SECONDS = 6.0

internal data class VoiceMarkUndo(val speakerId: String, val locallyMarked: Boolean)

internal fun removeVoiceMark(speaker: JSONObject): VoiceMarkUndo {
    val undo = VoiceMarkUndo(speaker.getString("id"), speaker.optBoolean("me"))
    speaker.put("me", false).put("notMe", true)
    return undo
}

/** Restore a Mac-derived match as a match, without replacing another locally confirmed voice. */
internal fun restoreVoiceMark(speakers: List<JSONObject>, undo: VoiceMarkUndo): JSONObject? {
    val target = speakers.firstOrNull { it.getString("id") == undo.speakerId } ?: return null
    if (!target.optBoolean("notMe") || target.optBoolean("ignored")) return null
    if (undo.locallyMarked && speakers.any { it !== target && it.optBoolean("me") }) return null
    return target.put("me", undo.locallyMarked).apply { remove("notMe") }
}

/**
 * Whether [speaker] is the user: marked "me" on this phone, or a whole voice (its cluster center, never a
 * single utterance) that matches this phone's stored voiceprint. Labels and transcription consent both use this.
 */
internal fun isMeSpeaker(speaker: JSONObject?, mac: Voiceprint?): Boolean {
    if (speaker == null || speaker.optBoolean("ignored") || speaker.optBoolean("notMe")) return false
    if (speaker.optBoolean("me")) return true
    if (mac == null || speaker.optDouble("seconds", 0.0) < MAC_ME_MIN_SECONDS) return false
    val center = speaker.vectorOrNull("vector") ?: return false
    if (center.size != mac.vector.size) return false
    return AudioPolicy.cosine(AudioPolicy.unit(center), AudioPolicy.unit(mac.vector)) >= mac.threshold
}

/**
 * Voices the phone no longer needs. Once it knows "me" (marked here, or the computer's voiceprint), only "me" stays
 * for good: voices that are "me", voices close enough to the computer's print to grow into "me", and voices the user
 * said are not "me" (else the same voice is claimed again). Everyone else is "对方" numbered within one conversation;
 * their voices go once that conversation is over (2026-12-06, user decision). A conversation stays open until the
 * capture gap after its last clip has passed, because a later clip still joins its numbering by these voices.
 * Before "me" is known, a voice stays while retained audio has it, so the phone can ask whether it is the user.
 */
internal fun unusedVoices(speakers: List<JSONObject>, clips: List<JSONObject>, mac: Voiceprint?, now: Long): List<JSONObject> {
    val knowsMe = mac != null || speakers.any { it.optBoolean("me") && !it.optBoolean("ignored") }
    fun voicesOf(list: List<JSONObject>) = list.flatMapTo(HashSet()) { clip ->
        clip.optJSONArray("utterances")?.objects().orEmpty().map { it.getString("speaker") }
    }
    if (!knowsMe) {
        val heard = voicesOf(clips)
        return speakers.filter {
            !it.optBoolean("me") && !it.optBoolean("ignored") && it.optString("name").isEmpty() && it.getString("id") !in heard
        }
    }
    val lastEnd = HashMap<String, Long>()
    for (clip in clips) clip.optString("conversation").takeIf(String::isNotEmpty)?.let { lastEnd.merge(it, clip.audioEnd(), ::maxOf) }
    val openUntil = AudioPolicy.CONVERSATION_GAP_MS + AUDIO_CLIP_SECONDS * 1000L
    val open = voicesOf(clips.filter { clip ->
        val conversation = clip.optString("conversation")
        conversation.isEmpty() || lastEnd.getValue(conversation) + openUntil > now
    })
    val print = mac?.let { AudioPolicy.unit(it.vector) }
    return speakers.filter { voice ->
        if (voice.optBoolean("notMe") || (voice.optBoolean("me") && !voice.optBoolean("ignored"))) return@filter false
        if (voice.getString("id") in open) return@filter false
        val center = voice.vectorOrNull("vector")
        val nearMe = print != null && center != null && center.size == print.size &&
            AudioPolicy.cosine(AudioPolicy.unit(center), print) >= mac.threshold
        !nearMe
    }
}

internal fun transcriptSpeakerLabel(speaker: JSONObject?, mac: Voiceprint? = null, number: () -> Int): String {
    if (isMeSpeaker(speaker, mac)) return SPEAKER_ME
    return speaker?.optString("name")?.takeIf(String::isNotEmpty)
        ?: number().let { if (it == UNNUMBERED) SPEAKER_OTHER else speakerNumber(it) }
}

/** Completion alone can also mean withdrawal. Only positively marked empty results may be reopened. */
internal fun JSONObject.emptyDailyRecognition() = optBoolean("emptyDailyText") &&
    microphoneClip(this) && optString("meeting").isEmpty() && optBoolean("analyzed") &&
    getJSONArray("utterances").objects().let { rows ->
        rows.isNotEmpty() && rows.all { it.optBoolean("done") && !it.has("record") }
    }

private fun JSONObject.emptyRecognition() =
    emptyDailyRecognition() || (optBoolean("emptyCallText") && automaticCall())

// Older manual completions had no reason marker. Keep their existing preview, never infer retry consent.
private fun JSONObject.priorManualCompletion(confirmed: Boolean) =
    confirmed && !isQuietReply() && !has("dailySession") && !has("emptyDailyText") && !automaticCall()

/** A voice heard this long has a stable center; shorter ones only attach to such voices (as on the Mac). */
internal const val PARTICIPANT_BIG_SECONDS = 6.0
internal const val PARTICIPANT_JOIN = 0.5
internal const val PARTICIPANT_ATTACH = 0.3

/** Label of a voice too short to tell apart yet: shown as plain "对方". */
internal const val UNNUMBERED = 0

internal data class Participant(val number: Int, val center: FloatArray, val seconds: Double)

/**
 * Which participant of this conversation a newly heard voice belongs to, or null for a new one. Per-span voices
 * split one person into dozens (a 3-hour call on 2026-11-22 had 226 "对方"); the Mac re-merges each conversation
 * with the same thresholds (AudioWorkerLogic.consolidate). Short voices join only long participants.
 */
internal fun joinParticipant(participants: List<Participant>, center: FloatArray, seconds: Double,
    join: Double = PARTICIPANT_JOIN, attach: Double = PARTICIPANT_ATTACH): Int? {
    val big = seconds >= PARTICIPANT_BIG_SECONDS
    val v = AudioPolicy.unit(center)
    return participants.filter { it.seconds >= PARTICIPANT_BIG_SECONDS }
        .map { it.number to AudioPolicy.cosine(AudioPolicy.unit(it.center), v) }
        .filter { it.second >= if (big) join else attach }
        .maxByOrNull { it.second }?.first
}

internal fun conversationPlaybackKey(conversationId: String): String = "conversation:$conversationId"

/**
 * Pick the longest speech utterance in retained audio for [conversationId], capped at 10 s,
 * so previewing an untranscribed conversation plays a clear voice snippet.
 */
internal fun pickConversationSample(
    clips: List<JSONObject>,
    conversationId: String,
    exists: (String) -> Boolean,
    maxSamples: Int = SAMPLE_RATE * 10,
    untranscribedOnly: Boolean = false,
    confirmed: Set<String> = emptySet(),
    owners: Set<String>? = null,
): SpeakerSample? {
    // The next file may have no conversation of its own. Never select it as a new owner.
    val byId by lazy { clips.associateBy { it.audioClipId() } }
    var best: SpeakerSample? = null
    var bestLength = 0
    for (clip in clips) {
        if (clip.optString("conversation") != conversationId) continue
        val clipId = clip.getString("id")
        if ((owners != null && clipId !in owners) || !exists(clipId)) continue
        if (untranscribedOnly && clip.playbackOnly() && !clip.canPreviewUnpublished()) continue
        val utterances = clip.getJSONArray("utterances").objects()
        if (untranscribedOnly && (utterances.any { it.optString("record").isNotEmpty() } ||
                utterances.all { it.optBoolean("done") } && !clip.emptyRecognition() &&
                !clip.priorManualCompletion(clipId in confirmed))) continue
        val totalSamples = clip.getInt("samples")
        if (clip.isQuietReply()) {
            if (!clip.wholeQuietReply() || owners != null && owners != setOf(clipId)) continue
            return SpeakerSample(clipId, 0, totalSamples, null)
        }
        for (u in utterances) {
            val start = u.getInt("start").coerceIn(0, totalSamples)
            val end = minOf(totalSamples, start + u.getInt("length"), start + maxSamples)
            if (end <= start) continue
            val capacity = maxSamples - (end - start)
            val tail = if (capacity > 0 && u.has("nextAudio")) {
                retainedContinuation(clip, u, byId, exists)?.let { it.copy(samples = minOf(capacity, it.samples)) }
            } else null
            val length = end - start + (tail?.samples ?: 0)
            if (length > bestLength) {
                bestLength = length
                best = SpeakerSample(clipId, start, end, tail)
            }
        }
    }
    return best
}

/** Encrypted index operations. Caller holds AudioRuntime.lock; no content goes through Preferences. */
internal class AudioLedger(private val store: AudioStore) {
    // Keep calls (including legacy meeting intervals), imports and surrounding microphone audio separate.
    private fun contextKey(clip: JSONObject) = clip.optString("origin", "microphone") + ":" +
        clip.optString("meeting") + ":" + clip.optString("dailySession")
    private fun utterances(clip: JSONObject) = clip.getJSONArray("utterances").objects()
    private fun start(clip: JSONObject, rows: List<JSONObject> = utterances(clip)) = clip.getLong("start") +
        (rows.minOfOrNull { it.getInt("start") } ?: 0) * 1000L / SAMPLE_RATE
    private fun end(clip: JSONObject, rows: List<JSONObject> = utterances(clip)) = clip.getLong("start") +
        (rows.maxOfOrNull { it.getInt("start") + it.spokenSamples() } ?: 0) * 1000L / SAMPLE_RATE

    /**
     * Migrates legacy indexes conservatively; legacy VAD counts never qualify as conversation counts.
     * Reconcile the whole index once at the start of a drain. Later analysis commits just its new rows.
     * Writes nothing when nothing changed.
     */
    fun prepare(): Boolean {
        var changed = false
        val changedClips = mutableSetOf<JSONObject>()
        val changedSpeakers = mutableSetOf<JSONObject>()
        // Retained audio can outlive the corresponding speaker. Only live voices need their
        // conversation lists reconciled, even when thousands of old IDs remain in clips.
        val speakers = store.speakers()
        val observed = speakers.associate { it.getString("id") to mutableSetOf<String>() }
        val published = store.indexedTranscriptIds() ?: store.transcripts().mapTo(hashSetOf()) { it.getString("recordId") }
        val recovered = hashSetOf<String>()
        val retained = store.clips().filterNot { it.playbackOnly() }
        // Older cross-block builds included successor IDs even when their own speech had not been analyzed.
        // There is no way to distinguish those IDs from an explicit selection of an analyzed successor.
        val legacyConfirmations = store.conversations().filter {
            it.has("userConfirmedClips") && !it.optBoolean("confirmedOwnersOnly")
        }
        if (legacyConfirmations.isNotEmpty()) {
            val successors = retained.filter { it.has("previousAudio") }.mapTo(HashSet()) { it.audioClipId() }
            for (conversation in legacyConfirmations) {
                conversation.put("userConfirmedClips", JSONArray((confirmedClipIds(conversation) - successors).sorted()))
                    .put("confirmedOwnersOnly", true)
            }
            changed = true
        }
        for (clip in retained.sortedBy { it.getLong("start") }) {
            val rows = utterances(clip)
            if (!clip.getBoolean("analyzed") || rows.isEmpty()) continue
            if (clip.optString("conversation").isEmpty()) {
                attach(clip)
                changedClips += clip
                changed = true
            }
            val conversation = clip.getString("conversation")
            for (row in rows) {
                if (!clip.isQuietReply()) observed[row.getString("speaker")]?.add(conversation)
                val record = row.optString("record")
                if (record.isNotEmpty() && record !in published && recovered.add(record)) {
                    appendTranscript(clip, record, null)
                    changed = true
                }
            }
        }
        for (speaker in speakers) {
            val existing = speaker.optJSONArray("conversations")
            val ids = existing?.let { a -> (0 until a.length()).mapTo(mutableSetOf()) { a.getString(it) } }
                ?: mutableSetOf()
            val additions = observed[speaker.getString("id")].orEmpty() - ids
            if (existing == null || additions.isNotEmpty()) {
                speaker.put("conversations", JSONArray((ids + additions).toList()))
                changedSpeakers += speaker
                changed = true
            }
        }
        if (changed) store.commit(changedClips, changedSpeakers)
        return changed
    }

    /** Called under the audio lock after assigning every span of one new block. A continuation
     * already has a conversation and an empty tail must not create one or count as a new voice. */
    fun saveAnalysis(clip: JSONObject, voices: Set<JSONObject>, quiet: List<IntRange> = emptyList(),
        retainSource: Boolean = true, quietNext: JSONObject? = null) {
        val attached = if (voices.isNotEmpty() && clip.optString("conversation").isEmpty()) attach(clip) else null
        for (speaker in voices) {
            val id = clip.getString("conversation")
            val ids = speaker.optJSONArray("conversations") ?: JSONArray().also { speaker.put("conversations", it) }
            if ((0 until ids.length()).none { ids.getString(it) == id }) ids.put(id)
        }
        if (quiet.isEmpty()) return store.saveAnalysis(clip, voices, attached)
        val replies = quiet.map { QuietClip(clip, it) }
        if (quietNext == null) store.saveQuietAnalysis(clip, voices, attached, replies, retainSource)
        else store.saveQuietAnalysis(clip, voices, attached, replies, retainSource, quietNext)
    }

    fun attach(clip: JSONObject): JSONObject {
        val existing = clip.optString("conversation")
        if (existing.isNotEmpty()) return checkNotNull(store.conversation(existing))
        if (clip.isQuietReply()) {
            val detached = JSONObject().put("id", UUID.randomUUID().toString()).put("labels", JSONObject())
                .put("quietOwner", clip.audioClipId())
            store.addConversation(detached)
            clip.put("conversation", detached.getString("id"))
            return detached
        }
        // Each selected recording has its own timeline; overlapping microphone/import clips cannot split it.
        val timeline = store.clips().filter {
            !it.playbackOnly() && !it.isQuietReply() &&
                it.optString("origin", "microphone") == clip.optString("origin", "microphone")
        }
        val previous = timeline.filter { it !== clip && it.getBoolean("analyzed") &&
            it.getLong("start") <= clip.getLong("start") }.maxByOrNull { it.getLong("start") }
        // Empty clips do not extend speech time, but a context transition still splits the conversation.
        val last = previous?.let { p ->
            timeline.filter { it !== clip && it.optString("conversation").isNotEmpty() &&
                it.getLong("start") <= p.getLong("start") }.maxByOrNull { it.getLong("start") }
        }
        // A long listening pause does not end an acknowledged room. Each new call has a fresh
        // run ID, even if the same app reconnects immediately. Daily audio keeps its normal gap.
        val sameCall = last != null && clip.automaticCall() && last.automaticCall() &&
            clip.getString("meeting") == last.getString("meeting")
        val same = last != null && contextKey(previous!!) == contextKey(clip) &&
            (sameCall || AudioPolicy.adjacent(end(last), start(clip), contextKey(last), contextKey(clip))) &&
            timeline.none { it.getLong("start") > last.getLong("start") &&
                it.getLong("start") < clip.getLong("start") && contextKey(it) != contextKey(clip) }
        val conversation = if (same) checkNotNull(store.conversation(last!!.getString("conversation")))
        else JSONObject().put("id", UUID.randomUUID().toString()).put("labels", JSONObject())
            .also(store::addConversation)
        clip.put("conversation", conversation.getString("id"))
        clip.callWarning()?.let { conversation.put("callWarning", it.code) }
        utterances(clip).forEach { participantLabel(conversation, it.getString("speaker")) }
        return conversation
    }

    /**
     * This voice's participant number in [conversation], or [UNNUMBERED] while it is a few short lines that match
     * nobody: such fragments are mostly one person's first words or noise, and numbering each one gave a single
     * conversation dozens of "对方 N" (2026-12-06 on a real phone: 2926 numbered others in 203 conversations, 2556 of
     * them under 6 s). An unnumbered voice is judged again each time it is heard, so it gets a number once it is long
     * enough or matches someone; lines already published keep plain "对方".
     */
    private fun participantLabel(conversation: JSONObject, speaker: String,
        knownVoices: Map<String, JSONObject>? = null): Int {
        val labels = conversation.getJSONObject("labels")
        if (labels.optInt(speaker, UNNUMBERED) != UNNUMBERED) return labels.getInt(speaker)
        val voices = knownVoices ?: store.speakers().associateBy { it.getString("id") }
        val numbers = labels.keys().asSequence().map { it to labels.getInt(it) }.filter { it.second != UNNUMBERED }.toList()
        val participants = numbers.groupBy({ it.second }, { voices[it.first] }).mapNotNull { (number, members) ->
            val known = members.filterNotNull().mapNotNull { m ->
                m.vectorOrNull("vector")?.let { AudioPolicy.unit(it) to m.optDouble("seconds", 0.0) }
            }
            if (known.isEmpty()) return@mapNotNull null
            val size = known.first().first.size
            if (known.any { it.first.size != size }) return@mapNotNull null
            val sum = FloatArray(size)
            for ((v, w) in known) for (i in 0 until size) sum[i] += (v[i] * w).toFloat()
            val seconds = known.sumOf { it.second }
            if (seconds <= 0) null else Participant(number, sum, seconds)
        }
        val own = voices[speaker]
        val center = own?.vectorOrNull("vector")
        val joined = if (center != null && participants.all { it.center.size == center.size })
            joinParticipant(participants, center, own.optDouble("seconds", 0.0)) else null
        val seconds = own?.optDouble("seconds", 0.0) ?: 0.0
        labels.put(speaker, joined ?: if (seconds < PARTICIPANT_BIG_SECONDS) UNNUMBERED else (numbers.maxOfOrNull { it.second } ?: 0) + 1)
        return labels.getInt(speaker)
    }

    /** One participant may hold several voices: it is "我" when any of them is, else the first name given to one. */
    private fun participantName(conversation: JSONObject?, number: Int, speaker: String, mac: Voiceprint?,
        find: (String) -> JSONObject? = ::findSpeaker, isMe: (JSONObject) -> Boolean = { isMeSpeaker(it, mac) }): String {
        val labels = conversation?.optJSONObject("labels")
        val members = if (number == UNNUMBERED) emptyList()
            else labels?.keys()?.asSequence()?.filter { labels.getInt(it) == number }?.toList().orEmpty()
        val voices = (listOf(speaker) + (members - speaker)).mapNotNull(find)
        if (voices.any(isMe)) return SPEAKER_ME
        return transcriptSpeakerLabel(voices.firstOrNull { it.optString("name").isNotEmpty() } ?: find(speaker), mac) { number }
    }
    fun label(clip: JSONObject, speaker: String): Int = if (clip.isQuietReply()) UNNUMBERED else
        participantLabel(checkNotNull(store.conversation(clip.getString("conversation"))), speaker)

    fun assign(vector: FloatArray, seconds: Double): JSONObject {
        val scored = store.speakers().map { it to AudioPolicy.cosine(vector, it.vectorAt("vector")) }
        val (best, score) = scored.maxByOrNull { it.second } ?: (null to -1.0)
        if (best != null && score >= .6) {
            val old = best.vectorAt("vector"); val weight = best.getDouble("seconds")
            if (!best.optBoolean("me") && !best.optBoolean("ignored") && best.optString("name").isEmpty()) {
                best.putVector("vector", AudioPolicy.unit(FloatArray(vector.size) {
                    ((old[it] * weight + vector[it] * seconds) / (weight + seconds)).toFloat()
                }))
            }
            best.put("seconds", weight + seconds).put("segments", best.getInt("segments") + 1)
            return best
        }
        return JSONObject().put("id", UUID.randomUUID().toString()).putVector("vector", vector)
            .put("order", System.currentTimeMillis()).put("seconds", seconds).put("segments", 1).put("conversations", JSONArray())
            .also(store::addSpeaker)
    }

    /** The voice that authorizes transcription: this phone's stored print, otherwise the voice marked "me". */
    fun meVoice(mac: Voiceprint? = null): FloatArray? =
        mac?.vector ?: store.speakers().firstOrNull { it.optBoolean("me") && !it.optBoolean("ignored") }?.vectorAt("vector")

    private fun confirmedClipIds(conversation: JSONObject?): Set<String> {
        val arr = conversation?.optJSONArray("userConfirmedClips") ?: return emptySet()
        return (0 until arr.length()).mapTo(HashSet()) { arr.getString(it) }
    }

    /** Whether the user explicitly confirmed this exact clip for one-off transcription without changing "me" voiceprints. */
    fun isClipConfirmed(clip: JSONObject): Boolean {
        val conversationId = clip.optString("conversation")
        if (conversationId.isEmpty()) return false
        val owner = conversation(conversationId) ?: return false
        val selected = owner.optJSONArray("userConfirmedClips") ?: return false
        val id = clip.audioClipId()
        if (clip.isQuietReply()) return owner.optString("quietOwner") == id && clip.wholeQuietReply() &&
            selected.length() == 1 && selected.getString(0) == id
        return (0 until selected.length()).any { selected.getString(it) == id }
    }

    fun isConversationConfirmed(conversationId: String): Boolean =
        conversationId.isNotEmpty() && confirmedClipIds(conversation(conversationId)).isNotEmpty()

    /** A single read of explicit choices for queue planning and status lists, never for publication. */
    private fun confirmedByConversation(conversationId: String? = null): Map<String, Set<String>> {
        if (conversationId != null) return mapOf(conversationId to confirmedClipIds(conversation(conversationId)))
        return buildMap {
            for (conversation in store.conversations()) {
                val id = conversation.getString("id")
                if (id !in this) put(id, confirmedClipIds(conversation))
            }
        }
    }

    fun pendingTranscriptionStatuses(conversationId: String? = null): Map<String, ManualTranscriptionStatus> = buildMap {
        val confirmed = confirmedByConversation(conversationId)
        for (clip in store.clips()) {
            val id = clip.transcriptionConversationId()
            if (id.isEmpty() || conversationId != null && id != conversationId) continue
            if ((clip.isQuietReply() || !clip.audioRetryExhausted()) && clip.audioClipId() !in confirmed[id].orEmpty()) continue
            if (clip.getBoolean("analyzed") && utterances(clip).all { it.optBoolean("done") }) continue
            if (!store.exists(clip.audioClipId())) continue
            val status = if (clip.optInt(AUDIO_FAILURES) > 0 && !clip.optBoolean(AUDIO_RETRY_REQUESTED)) {
                ManualTranscriptionStatus.FAILED
            } else ManualTranscriptionStatus.QUEUED
            if (get(id) != ManualTranscriptionStatus.FAILED) put(id, status)
        }
    }

    fun recordAudioFailure(clip: JSONObject) {
        updateAudioRetry(clip, clip.optInt(AUDIO_FAILURES) + 1, requested = false)
    }

    private fun updateAudioRetry(clip: JSONObject, failures: Int, requested: Boolean) {
        val persisted = JSONObject(clip, clip.keys().asSequence().toList().toTypedArray())
            .put(AUDIO_FAILURES, failures).put(AUDIO_RETRY_REQUESTED, requested)
        store.saveClip(persisted)
        clip.put(AUDIO_FAILURES, failures).put(AUDIO_RETRY_REQUESTED, requested)
    }

    /**
     * Authorize ONLY the exact retained untranscribed [clipIds] selected by the user.
     * Rejects empty selections and never sweeps in clips outside [clipIds] or later clips attached to the same conversation.
     */
    fun confirmConversation(conversationId: String, clipIds: Set<String>): Set<String> {
        val target = requireNotNull(conversation(conversationId)) { "对话已不存在" }
        require(clipIds.isNotEmpty()) { "这段录音已过保留期" }
        prepare()
        val eligibleClips = store.clips().filter { clip ->
            val id = clip.audioClipId()
            val rows = utterances(clip)
            id in clipIds && store.exists(id) && clip.getBoolean("analyzed") &&
                clip.optString("conversation") == conversationId && rows.isNotEmpty() &&
                rows.none { it.optString("record").isNotEmpty() } &&
                (rows.any { !it.optBoolean("done") } || clip.emptyDailyRecognition())
        }
        require(eligibleClips.isNotEmpty()) { "这段录音已过保留期" }
        val ids = eligibleClips.mapTo(mutableSetOf()) { it.audioClipId() }
        if (target.has("quietOwner") || eligibleClips.any { it.isQuietReply() }) {
            val clip = requireNotNull(eligibleClips.singleOrNull())
            val id = clip.audioClipId()
            val visible = listConversations(only = conversationId).singleOrNull()
            require(clip.wholeQuietReply() && target.optString("quietOwner") == id && clipIds == setOf(id) &&
                visible?.untranscribedClipIds == listOf(id) && visible.untranscribedAudioAvailable &&
                visible.untranscribedInfo?.hasQuietReplies == true)
            // Existence alone is not evidence that the displayed selection can still be decoded.
            val pcm = store.pcm(id)
            try { require(pcm.size == clip.getInt("samples") && pcm.any { it != 0f }) } finally { pcm.fill(0f) }
        }
        val merged = confirmedClipIds(target).toMutableSet()
        val added = merged.addAll(ids)
        if (added || target.has("userConfirmed")) {
            target.put("userConfirmedClips", JSONArray(merged.sorted())).put("confirmedOwnersOnly", true)
            target.remove("userConfirmed")
            store.save()
        }
        eligibleClips.filter { it.optInt(AUDIO_FAILURES) > 0 }.forEach {
            updateAudioRetry(it, it.optInt(AUDIO_FAILURES), requested = true)
        }
        // Only a new, explicit selection can reopen a completed daily clip with no readable
        // words. A rejected publication or a missing continuation has no such marker.
        for (clip in eligibleClips.filter { it.emptyDailyRecognition() }) {
            clip.remove("emptyDailyText")
            clip.remove("textPrepared")
            clip.remove("selectedLead")
            utterances(clip).forEach { it.remove("done") }
            clip.startAudioTiming(AudioStage.QUEUE, System.currentTimeMillis())
            store.saveClip(clip)
        }
        return ids
    }

    /**
     * Reopen previously confirmed work, or an exhausted automatic attempt under its original voice policy.
     * Retrying never authorizes new speech from the conversation.
     */
    fun retryConfirmedClips(conversationId: String, recordingEnabled: Boolean,
        modelsReady: Boolean = true, mac: Voiceprint? = null): Set<String> {
        val retained = store.clips().filter {
            it.transcriptionConversationId() == conversationId && store.exists(it.audioClipId())
        }
        if (retained.isEmpty()) throw AudioRetryRejected(R.string.untranscribed_expired)
        if (!recordingEnabled) throw AudioRetryRejected(R.string.recording_disabled)
        if (!modelsReady) throw AudioRetryRejected(R.string.recording_models_missing)
        val confirmed = confirmedClipIds(conversation(conversationId))
        val candidates = retained.filter { clip ->
            if (clip.isQuietReply()) isClipConfirmed(clip) && utterances(clip).any { !it.optBoolean("done") }
            else if (!clip.getBoolean("analyzed")) clip.audioRetryExhausted()
            else (clip.audioClipId() in confirmed || clip.audioRetryExhausted()) &&
                utterances(clip).any { !it.optBoolean("done") }
        }
        if (candidates.isEmpty()) throw AudioRetryRejected(R.string.untranscribed_retry_not_pending)
        val batch by lazy { TranscriptionBatch(mac) }
        val pending = candidates.filter {
            !it.getBoolean("analyzed") || it.audioClipId() in confirmed || batch.eligible(it, allowed = true)
        }
        if (pending.isEmpty()) throw AudioRetryRejected(R.string.untranscribed_retry_needs_voice)
        pending.filter { it.optInt(AUDIO_FAILURES) > 0 }.forEach {
            updateAudioRetry(it, it.optInt(AUDIO_FAILURES), requested = true)
        }
        return pending.mapTo(mutableSetOf()) { it.audioClipId() }
    }

    fun conversationSample(conversationId: String, clips: List<JSONObject>, owners: Set<String>? = null) =
        pickConversationSample(clips, conversationId, store::playable, untranscribedOnly = true,
            confirmed = confirmedClipIds(conversation(conversationId)), owners = owners)

    fun conversationAudioAvailable(conversationId: String): Boolean =
        conversationSample(conversationId, store.clips()) != null

    /**
     * Only retain indexes during one policy revision. A change to "me", deletion or pause
     * interrupts the drain. New captures wait for the next drain to analyze their speech.
     */
    inner class TranscriptionBatch(private val mac: Voiceprint?, val voice: FloatArray? = meVoice(mac),
        private val processingOpen: (JSONObject) -> Boolean = { !it.playbackOnly() }) {
        private val confirmed by lazy { confirmedByConversation() }
        private val clips by lazy { store.clips() }
        private val byId by lazy { clips.associateBy { it.audioClipId() } }
        private val byConversation by lazy { clips.groupBy { it.optString("conversation") } }
        private val speakers by lazy { store.speakers().associateBy { it.getString("id") } }
        private val mine = mutableMapOf<String, Boolean>()
        // Reuse the voice check until the earliest kept evidence expires. Scanning every
        // file again for each line would make a long interview quadratic in clip count.
        private val presence = mutableMapOf<String, Pair<Boolean, JSONObject?>>()

        fun isMine(speaker: String): Boolean = mine.getOrPut(speaker) { isMeSpeaker(speakers[speaker], mac) }

        // Short chance matches from someone else's game or video do not count as participation.
        private fun present(id: String): Boolean {
            presence[id]?.let { (heard, first) -> if (first == null || processingOpen(first)) return heard }
            val members = byConversation[id].orEmpty()
            var earliest: JSONObject? = null
            val seconds = members.sumOf { clip ->
                if (clip.isQuietReply() || !processingOpen(clip)) return@sumOf 0.0
                val mineHere = utterances(clip).filter { isMine(it.getString("speaker")) }
                if (mineHere.isEmpty() || !store.exists(clip.audioClipId())) return@sumOf 0.0
                if (clip.keptGroup() != null && clip.getLong("start") < (earliest?.getLong("start") ?: Long.MAX_VALUE))
                    earliest = clip
                mineHere.sumOf { row ->
                    val tail = if (row.has("nextAudio")) retainedContinuation(clip, row, byId) { next ->
                        byId[next]?.let(processingOpen) == true && store.exists(next)
                    } else null
                    (row.detectedLength() + (tail?.samples ?: 0)).toDouble() / SAMPLE_RATE
                }
            }
            val heard = AudioPolicy.mePresent(seconds)
            presence[id] = heard to earliest
            return heard
        }

        fun labelsFor(clip: JSONObject) = transcriptLabels(clip, mac, speakers)

        fun addTranscript(clip: JSONObject, record: String) = persistTranscript(clip, record, speakers)

        fun candidate(clip: JSONObject, allowed: Boolean): Boolean {
            val id = clip.optString("conversation")
            return checkClip(clip, allowed, clip.automaticCall() ||
                (id.isNotEmpty() && clip.audioClipId() in confirmed[id].orEmpty()))
        }

        // Re-read manual permission both before opening the audio and before publishing its text.
        fun eligible(clip: JSONObject, allowed: Boolean) =
            checkClip(clip, allowed, clip.automaticCall() || isClipConfirmed(clip))

        private fun checkClip(clip: JSONObject, allowed: Boolean, explicit: Boolean): Boolean {
            if (!allowed || !processingOpen(clip)) return false
            if (clip.isQuietReply()) return explicit && isClipConfirmed(clip) && store.exists(clip.audioClipId())
            val id = clip.optString("conversation")
            val heard = !explicit && voice != null && id.isNotEmpty() && present(id)
            return AudioPolicy.conversationAllowed(voice != null, heard, allowed, explicit) &&
                store.exists(clip.audioClipId())
        }
    }

    fun eligible(clip: JSONObject, allowed: Boolean, mac: Voiceprint? = null,
        voice: FloatArray? = meVoice(mac)) = TranscriptionBatch(mac, voice).eligible(clip, allowed)

    fun rename(id: String, name: String?) {
        val clean = name?.trim()?.takeIf(String::isNotEmpty)
        require(clean == null || (clean.length <= 80 && clean.none(Char::isISOControl))) { "姓名需在 80 字以内" }
        store.saveSpeakers(listOf(speaker(id).put("name", clean?.let { Secrets.redact(it).text })))
    }
    fun markMe(id: String) {
        val target = speaker(id)
        store.speakers().forEach { it.put("me", it === target) }
        target.remove("notMe")
        target.put("ignored", false); store.saveSpeakers(store.speakers())
    }
    /** Also overrides a Mac voiceprint match, so "this is not me" sticks for a voice the Mac claimed. */
    fun unmarkMe(id: String): VoiceMarkUndo {
        val target = speaker(id)
        val undo = removeVoiceMark(target)
        store.saveSpeakers(listOf(target))
        return undo
    }

    fun undoUnmarkMe(undo: VoiceMarkUndo) {
        val restored = checkNotNull(restoreVoiceMark(store.speakers(), undo)) { "声音标记已变更" }
        store.saveSpeakers(listOf(restored))
    }
    fun ignore(id: String, ignored: Boolean) {
        store.saveSpeakers(listOf(speaker(id).put("ignored", ignored).apply { if (ignored) put("me", false) }))
    }

    /** Restore skipped voices that still have retained samples so the user can re-confirm "Me" after an accidental "No". */
    fun restoreIgnoredCandidates(): Int {
        val sampled = store.clips().flatMapTo(HashSet()) { clip ->
            if (!store.exists(clip.getString("id"))) emptyList()
            else utterances(clip).map { it.getString("speaker") }
        }
        val restored = store.speakers().filter { it.optBoolean("ignored") && it.getString("id") in sampled }
        if (restored.isEmpty()) return 0
        restored.forEach { it.put("ignored", false) }
        store.saveSpeakers(restored)
        return restored.size
    }
    private fun findSpeaker(id: String) = store.speaker(id)
    private fun speaker(id: String) = requireNotNull(findSpeaker(id)) { "说话人已不存在" }

    fun transcriptLabel(clip: JSONObject, speakerId: String, mac: Voiceprint? = null): String =
        transcriptLabels(clip, mac, store.speakers().associateBy { it.getString("id") })(speakerId)

    /** Resolve the live conversation once, but assign numbers in utterance order as before. */
    private fun transcriptLabels(clip: JSONObject, mac: Voiceprint?, voices: Map<String, JSONObject>): (String) -> String {
        if (clip.isQuietReply()) return { QUIET_REPLY_LABEL }
        val conversation = checkNotNull(conversation(clip.getString("conversation")))
        return { speaker ->
            val number = participantLabel(conversation, speaker, voices)
            participantName(conversation, number, speaker, mac, voices::get)
        }
    }

    private fun conversation(id: String) = store.conversation(id)

    fun persistTranscript(clip: JSONObject, record: String, voices: Map<String, JSONObject>? = null) {
        // Any match prevents duplicate publication. Playback separately rejects ambiguous IDs.
        val published = store.indexedTranscriptIds()?.contains(record) ?: store.transcripts().any { it.getString("recordId") == record }
        if (!published) appendTranscript(clip, record, voices)
    }

    private fun appendTranscript(clip: JSONObject, record: String, voices: Map<String, JSONObject>?) {
        val conversation = checkNotNull(conversation(clip.getString("conversation")))
        val originals = utterances(clip)
        val rows = originals.map { u -> JSONObject().put("start", u.getInt("start"))
            .put("length", u.getInt("length")).put("speaker", u.getString("speaker"))
            .put("label", if (clip.isQuietReply()) UNNUMBERED else participantLabel(conversation, u.getString("speaker"), voices)).apply {
                if (u.has("text")) put("text", u.getString("text"))
                if (PHONE_RELISTEN_ENABLED && u.has("language")) {
                    put("language", u.get("language"))
                    if (u.optBoolean("textFromPrimaryOnly")) put("relistenPrimaryOnly", true)
                }
                u.optJSONObject("nextAudio")?.let { put("nextAudio", it) }
            } }
        store.addTranscript(JSONObject().put("recordId", record)
            .apply { if (clip.isQuietReply()) put(QUIET_REPLY, true) }
            .put("clipId", clip.getString("id")).put("conversationId", clip.getString("conversation"))
            .put("start", start(clip, originals)).put("end", end(clip, originals))
            .put("utterances", JSONArray(rows)))
    }

    fun render(record: String, fallback: String, mac: Voiceprint? = null): String =
        renderDetails(mapOf(record to fallback), mac).getValue(record).body

    /**
     * Renders many transcripts with one pass over the index: a long conversation has dozens of records, and looking
     * each one's transcript, conversation and voices up from scratch (and re-deciding "is this me" from the stored
     * vector every line) made opening it take seconds.
     */
    fun renderDetails(
        records: Map<String, String>,
        mac: Voiceprint? = null,
        retentionDays: Int = 0,
        now: Long = System.currentTimeMillis(),
        hasPlayableRecord: ((String, String) -> Boolean)? = null,
        includeAudio: Boolean = true,
    ): Map<String, TranscriptDetail> {
        val rows = store.transcripts().filter { it.getString("recordId") in records }.groupBy { it.getString("recordId") }
        val clipsById by lazy { store.clips().associateBy { it.getString("id") } }
        val conversationsById by lazy { store.conversations().associateBy { it.getString("id") } }
        val speakersById by lazy { store.speakers().associateBy { it.getString("id") } }
        val me = HashMap<String, Boolean>()
        val isMe = { voice: JSONObject -> me.getOrPut(voice.getString("id")) { isMeSpeaker(voice, mac) } }
        return records.mapValues { (record, fallback) ->
            val row = rows[record]?.singleOrNull() ?: return@mapValues TranscriptDetail(fallback)
            val utterances = row.getJSONArray("utterances").objects()
            val published = utterances.mapIndexedNotNull { index, utterance ->
                publishedUtteranceText(utterance)?.let { index to it }
            }
            if (published.isEmpty()) return@mapValues TranscriptDetail(fallback)
            // The immutable History body may have additional redactions. Never replace those with ledger text.
            if (hasPlayableRecord != null && fallback.lines().map { it.substringAfter('：', "") } != published.map { it.second }) {
                return@mapValues TranscriptDetail(fallback)
            }
            val conversationId = row.getString("conversationId")
            val conversation = conversationsById[conversationId]
            val lines = published.map { (index, text) ->
                val u = utterances[index]
                val name = if (row.isQuietReply()) QUIET_REPLY_LABEL else participantName(conversation, u.getInt("label"), u.getString("speaker"), mac,
                    { speakersById[it] }, isMe)
                "${transcriptSpeakerPrefix(name)}：$text"
            }
            val clip = if (!includeAudio || hasPlayableRecord == null) null else clipsById[row.getString("clipId")]
            val audio = if (clip == null || hasPlayableRecord == null) emptyMap()
                else retainedTranscriptAudio(clip, row, retentionDays, now, store::playable, hasPlayableRecord,
                    clipsById::get, playback = true)
            val participants = buildMap {
                published.forEachIndexed { line, (index, _) ->
                    val number = utterances[index].getInt("label")
                    if (conversationId.isNotEmpty() && number != UNNUMBERED) {
                        put(line, TranscriptParticipant(conversationId, number))
                    }
                }
            }
            val spokenAt = clip?.let { current ->
                published.mapIndexed { line, (index, _) ->
                    line to (current.getLong("start") + utterances[index].getInt("start") * 1000L / SAMPLE_RATE)
                }.toMap()
            }.orEmpty()
            TranscriptDetail(lines.joinToString("\n"), buildMap {
                published.forEachIndexed { line, (index, _) -> audio[index]?.let { put(line, it) } }
            }, participants, spokenAt)
        }
    }

    fun retainedUtterance(target: TranscriptAudio, days: Int, hasLocalRecord: (String, String) -> Boolean) =
        lookupUtterance(target, days, hasLocalRecord, playback = false)

    fun playableUtterance(target: TranscriptAudio, days: Int, hasLocalRecord: (String, String) -> Boolean) =
        lookupUtterance(target, days, hasLocalRecord, playback = true)

    private fun lookupUtterance(target: TranscriptAudio, days: Int, hasLocalRecord: (String, String) -> Boolean,
        playback: Boolean): RetainedUtterance? {
        val row = store.transcript(target.recordId) ?: return null
        val clips = store.clips().associateBy { it.audioClipId() }
        val clip = clips[target.clipId] ?: return null
        return retainedTranscriptAudio(clip, row, days, System.currentTimeMillis(),
            if (playback) store::playable else store::exists, hasLocalRecord, clips::get, playback)
            .get(target.utterance)?.takeIf { it.audio == target }
    }

    /** Check the text queue before touching any audio. Keep the whole conversation as language
     * context, but only the unsettled roots can be rewritten. Caller holds the audio lock. */
    fun pendingRelistenScenes(unsettled: (Collection<String>) -> Set<String>): List<RelistenScene> {
        val rows = store.transcripts().filterNot { it.isQuietReply() }
        val indexed = rows.mapNotNull { row ->
            val utterances = row.getJSONArray("utterances")
            if ((0 until utterances.length()).any { utterances.getJSONObject(it).has("language") })
                row.getString("recordId") else null
        }
        if (indexed.isEmpty()) return emptyList()
        val pending = unsettled(indexed)
        if (pending.isEmpty()) return emptyList()
        val roots = HashMap<String, MutableSet<String>>()
        for (row in rows) {
            val root = row.getString("recordId")
            if (root !in pending) continue
            val id = row.getString("conversationId")
            if (id.isNotEmpty()) roots.getOrPut(id) { HashSet() }.add(root)
        }
        if (roots.isEmpty()) return emptyList()
        val clipEnds = HashMap<String, Long>()
        for (clip in store.clips()) {
            if (clip.playbackOnly()) continue
            val id = clip.optString("conversation")
            if (id !in roots) continue
            if (microphoneClip(clip) && clip.canAttemptAudio() &&
                (!clip.getBoolean("analyzed") || utterances(clip).any { !it.optBoolean("done") })) {
                roots.remove(id)
            } else clipEnds.merge(id, end(clip), ::maxOf)
        }
        if (roots.isEmpty()) return emptyList()
        return rows.asSequence().filter { it.getString("conversationId") in roots }
            .groupBy { it.getString("conversationId") }.map { (id, members) ->
                val last = maxOf(clipEnds[id] ?: Long.MIN_VALUE, members.maxOf { it.getLong("end") })
                RelistenScene(roots.getValue(id), members, last + AudioPolicy.CONVERSATION_GAP_MS)
            }
    }

    /** When each conversation was last heard, without building the full conversation list. */
    fun conversationEnds(): Map<String, Long> {
        val ends = HashMap<String, Long>()
        fun note(id: String, end: Long) { if (id.isNotEmpty()) ends.merge(id, end, ::maxOf) }
        store.transcripts().forEach { note(it.getString("conversationId"), it.getLong("end")) }
        store.clips().forEach { note(it.optString("conversation"), end(it)) }
        return ends
    }

    private data class MissingPart(
        val id: String, val capture: Long, val start: Long, val end: Long, val playable: Boolean,
        val state: State, val call: Boolean, val ownWords: List<OwnWords>, val quiet: Boolean,
        val kept: Boolean, val playbackOnly: Boolean,
    )

    fun listConversations(mac: Voiceprint? = null, only: String? = null): List<AudioConversation> {
        val warnings = HashMap<String, CallAudioWarning>()
        val scenes = if (only == null) store.conversations() else listOfNotNull(store.conversation(only))
        val confirmedByConv = scenes.associate { conv ->
            conv.callWarning()?.let { warnings[conv.getString("id")] = it }
            conv.getString("id") to confirmedClipIds(conv)
        }
        val playableIds = HashSet<String>()
        val missing = HashMap<String, MutableList<MissingPart>>()
        val mySamples = HashMap<String, Long>()
        val clips = store.clips()
        val byId by lazy { clips.associateBy { it.audioClipId() } }
        val mine by lazy {
            store.speakers().filter { isMeSpeaker(it, mac) }.mapTo(hashSetOf()) { it.getString("id") }
        }
        val clipRows = ArrayList<AudioConversation>()
        for (clip in clips) {
            val id = clip.transcriptionConversationId()
            if (id.isEmpty() || only != null && id != only) continue
            val clipId = clip.getString("id")
            clip.callWarning()?.let { warnings[id] = it }
            val rows = utterances(clip)
            val clipStart = start(clip, rows)
            val clipEnd = if (clip.getBoolean("analyzed")) end(clip, rows) else clip.audioEnd()
            val hasRecord = rows.any { it.optString("record").isNotEmpty() }
            if (!hasRecord && clip.playbackOnly() && !clip.canPreviewUnpublished()) continue
            val call = clip.automaticCall()
            // One playable clip suffices for the conversation. Unpublished audio and my speech
            // still need their own file checks, including in a partly transcribed conversation.
            val needsFile = !hasRecord || id !in playableIds || !call && rows.any { it.optString("speaker") in mine }
            val exists = needsFile && store.playable(clipId)
            if (exists && rows.isNotEmpty()) playableIds += id
            if (exists && !clip.playbackOnly() && !call && !clip.isQuietReply()) for (row in rows) {
                if (row.optString("speaker") !in mine) continue
                val tail = if (row.has("nextAudio")) retainedContinuation(clip, row, byId, store::exists) else null
                mySamples[id] = (mySamples[id] ?: 0L) + row.detectedLength() + (tail?.samples ?: 0)
            }
            val confirmed = clipId in confirmedByConv[id].orEmpty()
            val waiting = !clip.getBoolean("analyzed") || rows.any { !it.optBoolean("done") }
            val empty = !waiting && rows.isNotEmpty() && clip.emptyRecognition()
            val prior = !waiting && rows.isNotEmpty() && clip.priorManualCompletion(confirmed)
            if (exists && !hasRecord && (waiting || empty || prior)) {
                val state = when {
                    clip.playbackOnly() -> State.PREVIEW_ONLY
                    clip.isQuietReply() && !confirmed -> State.WAITING
                    empty -> State.NO_WORDS
                    prior -> State.PREVIEW_ONLY
                    !clip.canAttemptAudio() -> State.FAILED
                    clip.audioStage() == AudioStage.TRANSCRIPTION -> State.TRANSCRIBING
                    clip.audioStage() == AudioStage.RETRY && !clip.optBoolean(AUDIO_RETRY_REQUESTED) -> State.RETRYING
                    call || confirmed || clip.audioRetryExhausted() || clip.audioStage() == AudioStage.QUEUE -> State.QUEUED
                    else -> State.WAITING
                }
                val said = if (clip.isQuietReply() || clip.playbackOnly()) emptyList() else rows.mapNotNull { row ->
                    if (row.optBoolean("done") || row.getString("speaker") !in mine) return@mapNotNull null
                    val text = row.ownText()?.takeIf { it.any(Char::isLetterOrDigit) } ?: return@mapNotNull null
                    if (row.ownTextTail() != null && retainedContinuation(clip, row, byId, store::exists) == null) {
                        return@mapNotNull null
                    }
                    val from = clip.getLong("start") + row.getInt("start") * 1000L / SAMPLE_RATE
                    OwnWords(from, from + row.spokenSamples() * 1000L / SAMPLE_RATE, text)
                }
                missing.getOrPut(id) { ArrayList() } += MissingPart(clipId, clip.getLong("start"), clipStart,
                    clipEnd, rows.isNotEmpty() && (!clip.isQuietReply() || clip.wholeQuietReply()), state, call, said,
                    clip.isQuietReply(), clip.keptGroup() != null, clip.playbackOnly())
            }
            clipRows += AudioConversation(id, clipStart, clipEnd, listOf(clipId), emptyList())
        }
        val records = if (only == null) store.transcripts() else store.transcriptsOf(only)
        val rows = records.map { r -> AudioConversation(r.getString("conversationId"),
            r.getLong("start"), r.getLong("end"), listOf(r.getString("clipId")), listOf(r.getString("recordId"))) } +
            clipRows
        return rows.groupBy { it.id }.map { (id, parts) ->
            val confirmedClips = confirmedByConv[id].orEmpty()
            // A quiet block in an otherwise readable conversation must not create another row.
            val candidates = missing[id].orEmpty()
            val pending = candidates.filterNot { it.state == State.NO_WORDS }
            val visible = if (pending.isEmpty() && parts.none { it.recordIds.isNotEmpty() }) candidates else pending
            val untranscribedClips = visible.map { it.id }
            val info = visible.takeIf { it.isNotEmpty() }?.let {
                val due = it.filterNot { part -> part.kept }
                UntranscribedInfo(due.ifEmpty { it }.minOf { part -> part.capture }, (mySamples[id] ?: 0L) * 1000L / SAMPLE_RATE,
                    it.maxOf { part -> part.state }, it.flatMap { part -> part.ownWords }.sortedBy(OwnWords::start),
                    hasQuietReplies = it.any { part -> part.quiet }, kept = due.isEmpty(),
                    playbackOnly = it.all { part -> part.playbackOnly })
            }
            val allUntranscribedConfirmed = if (untranscribedClips.isNotEmpty()) {
                untranscribedClips.all { it in confirmedClips }
            } else {
                confirmedClips.isNotEmpty()
            }
            AudioConversation(
                id = id,
                start = parts.minOf { it.start },
                end = parts.maxOf { it.end },
                clipIds = parts.flatMap { it.clipIds }.distinct(),
                recordIds = parts.flatMap { it.recordIds }.distinct(),
                audioAvailable = id in playableIds,
                userConfirmed = allUntranscribedConfirmed,
                transcribePending = info?.pending == true,
                hasUntranscribedClips = visible.isNotEmpty(),
                untranscribedAudioAvailable = visible.any { it.playable },
                untranscribedStart = visible.minOfOrNull { it.start },
                untranscribedEnd = visible.maxOfOrNull { it.end },
                untranscribedClipIds = untranscribedClips.distinct(),
                callWarning = warnings[id],
                callWithoutText = info?.state == State.NO_WORDS && visible.all { it.call },
                untranscribedInfo = info,
            )
        }.sortedByDescending { it.start }
    }
}

/**
 * The grouping [AudioLedger.listConversations] gives the same transcripts, without anything only clip files know
 * (playback, untranscribed clips, pending work), so the first screen's rows keep their keys when those arrive.
 */
internal fun transcriptConversations(transcripts: List<JSONObject>): List<AudioConversation> =
    transcripts.groupBy { it.getString("conversationId") }.map { (id, rows) ->
        AudioConversation(
            id = id,
            start = rows.minOf { it.getLong("start") },
            end = rows.maxOf { it.getLong("end") },
            clipIds = rows.map { it.getString("clipId") }.distinct(),
            recordIds = rows.map { it.getString("recordId") }.distinct(),
        )
    }.sortedByDescending { it.start }
