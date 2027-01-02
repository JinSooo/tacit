package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Base64

/**
 * An old recording can lose its index while the Vault still owns an outstanding deletion.
 * Only the capture writer can label NEW blocks as independent of that exact batch. The label
 * lives inside the encrypted clip or the authenticated first journal entry, never in a filename.
 * No timestamp, import, old journal or subsequent recovery can supply it retroactively.
 */
internal const val CAPTURE_DURING_ERASURE = "captureDuringErasure"

internal class PendingActivityAudio(deletions: List<AudioRecordDeletion>) {
    val records = deletions.mapTo(HashSet()) { it.id }
    val refs = deletions.mapNotNullTo(HashSet()) { it.sourceRef }

    init { require(records.isNotEmpty()) }

    val stamp: String = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256")
        .digest(JSONArray(records.sorted()).toString().encodeToByteArray()))

    /** Work on a snapshot under the audio lock. Both an owner and its continuation must be safe. */
    fun available(store: AudioStore, origins: Map<String, String?>, sourceRef: (String) -> String): AudioStore {
        val held = records.mapNotNullTo(HashSet()) { origins[it] }
        val allowed = HashSet<String>()
        val links = mutableMapOf<String, MutableSet<String>>()
        fun link(id: String, other: String) {
            links.getOrPut(id, ::mutableSetOf).add(other)
            links.getOrPut(other, ::mutableSetOf).add(id)
        }
        fun inspect(id: String, item: JSONObject) {
            item.audioContinuation("previousAudio")?.let { link(id, it.clipId) }
            for (line in item.optJSONArray("utterances")?.objects().orEmpty()) {
                if (line.optString("record") in records) held += id
                line.audioContinuation()?.let { link(id, it.clipId) }
            }
        }
        for (clip in store.clips()) {
            val id = clip.audioClipId()
            if (clip.optString(CAPTURE_DURING_ERASURE) == stamp && !clip.optBoolean("segmentSplit") &&
                microphoneClip(clip) && sourceRef(id) !in refs) allowed += id
            inspect(id, clip)
        }
        for (row in store.transcripts()) {
            val id = row.getString("clipId")
            if (row.getString("recordId") in records) held += id
            inspect(id, row)
        }
        allowed.removeAll(held)
        // Even a one-sided link in the saved transcript can point at the next block's prefix.
        val queue = ArrayDeque(links.keys.filterNot(allowed::contains))
        while (queue.isNotEmpty()) {
            for (neighbor in links[queue.removeFirst()].orEmpty()) if (allowed.remove(neighbor)) queue.addLast(neighbor)
        }
        return CapturedAudioStore(store, allowed)
    }
}

/**
 * An audio ledger can rebuild transcripts, group conversations and authorize transcription before
 * reading any samples. Filter the ledger's inputs as well as PCM. Inherit AudioStore's query helpers
 * so clip(id), transcript(id), clipsOf(...) etc. can never delegate around the filtered lists.
 * Deletion, sync, backup and maintenance use the original store and the strict initialization gate.
 */
private class CapturedAudioStore(private val disk: AudioStore, private val allowed: Set<String>) : AudioStore {
    override fun clips() = disk.clips().filter { it.audioClipId() in allowed }
    override fun transcripts() = disk.transcripts().filter { it.getString("clipId") in allowed }
    override fun conversations(): List<JSONObject> {
        val visible = clips().mapTo(hashSetOf()) { it.transcriptionConversationId() }
        return disk.conversations().filter { it.getString("id") in visible }
    }
    override fun exists(id: String) = id in allowed && disk.exists(id)
    override fun retainedForPlayback(id: String) = id in allowed && disk.retainedForPlayback(id)
    override val deletingClips get() = disk.deletingClips
    override fun hasStoredPcm(id: String) = id in allowed && disk.hasStoredPcm(id)
    override fun pcm(id: String): FloatArray {
        check(id in allowed)
        return disk.pcm(id)
    }

    // Voice enrolment remains local to the phone. Samples always come from clips() and pcm().
    override fun speakers() = disk.speakers()
    override fun localVoiceState() = disk.localVoiceState()
    override fun addSpeaker(speaker: JSONObject) = disk.addSpeaker(speaker)
    override fun setLocalVoiceState(state: JSONObject?) = disk.setLocalVoiceState(state)
    override fun addConversation(conversation: JSONObject) = disk.addConversation(conversation)
    override fun addTranscript(row: JSONObject) {
        check(row.getString("clipId") in allowed)
        disk.addTranscript(row)
    }

    override fun save(vararg clips: JSONObject) = commit(clips.toList())
    override fun saveClip(clip: JSONObject) {
        check(clip.audioClipId() in allowed)
        disk.saveClip(clip)
    }
    override fun saveSpeakers(speakers: Collection<JSONObject>) = disk.saveSpeakers(speakers)
    override fun commit(clips: Collection<JSONObject>, speakers: Collection<JSONObject>) {
        check(clips.all { it.audioClipId() in allowed })
        disk.commit(clips, speakers)
    }
    override fun saveAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?) {
        check(clip.audioClipId() in allowed)
        disk.saveAnalysis(clip, voices, attached)
    }
    override fun saveQuietAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?,
        replies: List<QuietClip>, retainSource: Boolean, next: JSONObject?) {
        check(clip.audioClipId() in allowed && (next == null || next.audioClipId() in allowed))
        if (next == null) disk.saveQuietAnalysis(clip, voices, attached, replies, retainSource)
        else disk.saveQuietAnalysis(clip, voices, attached, replies, retainSource, next)
    }
    override fun savePublication(clip: JSONObject, recordId: String?) {
        check(clip.audioClipId() in allowed)
        disk.savePublication(clip, recordId)
    }
    override fun prune(days: Int) = disk.prune(days)
    override fun discard(clipId: String) {
        check(clipId in allowed)
        disk.discard(clipId)
    }
    override fun deleteConversationAudio(conversationId: String, clipIds: Set<String>): DeleteConversationAudioResult =
        error("Pending audio deletion")
}

internal class LocalRecordings(val store: AudioStore, retention: () -> Int) {
    val ledger = AudioLedger(store)
    val queries = AudioQueries(store, ledger, retention)
    fun previewClips(days: Int, conversation: Boolean = false): List<JSONObject> {
        val now = System.currentTimeMillis()
        return store.clips().filter { it.canProcessAt(now, days) || conversation && it.keptGroup() != null }
    }
}
