package top.jinso.tacit.audio

import org.json.JSONObject

internal data class AudioStorageUsage(
    val clips: Int, val hasVoiceprints: Boolean, val packedModels: Boolean = false,
    private val unindexedClips: Int = 0,
    val clearPending: Boolean = false,
    val conversationDeletePending: Boolean = false,
    val journalCleanupPending: Boolean = false,
    private val activityAudioPending: Boolean = false,
    private val residualFiles: Boolean = false,
) {
    // Orphans left by older versions require a fresh, explicit clear-all confirmation.
    // They cannot be played or used to bypass a pending deletion of one activity.
    val storedClips: Int get() = clips + unindexedClips
    val hasOriginals: Boolean get() = storedClips > 0 || hasVoiceprints || residualFiles
    val canClear: Boolean get() = hasOriginals && !activityAudioPending && !clearPending && !conversationDeletePending
    val canRestore: Boolean get() = storedClips > 0 || packedModels
}

/** Query paths shared by AudioController and isolated storage tests. */
internal class AudioQueries(private val store: AudioStore, private val ledger: AudioLedger,
    private val retentionDays: () -> Int, private val voiceprint: () -> Voiceprint? = { store.localVoiceprint() }) {
    /** This phone holds a voiceprint for "me" (upgraded or seeded once at pairing), so it need not ask again. */
    fun macVoiceKnown(): Boolean = voiceprint() != null
    /** This phone knows "me": its own print or a voice confirmed here. Never depends on a connection. */
    fun hasLocalVoice(): Boolean = voiceprint() != null || store.hasMarkedMe()
    fun storageUsage(): AudioStorageUsage {
        store.prune(retentionDays())
        val count = store.clips().size
        val voices = voiceprint() != null || store.speakers().isNotEmpty()
        val unindexed = store.unindexedAudioCount()
        return AudioStorageUsage(count, voices, unindexedClips = unindexed,
            residualFiles = count == 0 && !voices && unindexed == 0 && store.hasResidualAudioFiles())
    }

    fun listClips(): List<AudioClip> {
        store.prune(retentionDays())
        // Every clip in the index has its PCM: load() drops metadata without audio, deletions drop both.
        return store.clips().map { AudioClip(
            it.getString("id"), it.getLong("start"), it.getInt("samples") * 1000L / SAMPLE_RATE,
            it.getBoolean("analyzed"), it.optString("conversation").takeIf(String::isNotEmpty)) }
    }
    fun listConversations(): List<AudioConversation> {
        ledger.prepare()
        return ledger.listConversations(voiceprint())
    }
    fun conversationAudioAvailable(conversationId: String): Boolean {
        store.prune(retentionDays())
        return ledger.conversationAudioAvailable(conversationId)
    }
    private data class SpeakerSnapshot(
        val speakers: List<String>,
        val voiceprint: Voiceprint?,
        val conversationEnds: Map<String, Long>,
        val clipSpeakers: List<Pair<String, List<String>>>,
    )

    fun listSpeakers(includeIgnored: Boolean = false, lock: Any = this): List<AudioSpeaker> =
        synchronized(lock) { speakerListRead(includeIgnored) }.invoke()

    /** Snapshot the same view as the conversation list. Probe sample files after releasing the lock. */
    fun speakerListRead(includeIgnored: Boolean = false): () -> List<AudioSpeaker> {
        // These can persist expiry or upgrade old clip and voice metadata.
        store.prune(retentionDays())
        ledger.prepare()
        val snapshot = SpeakerSnapshot(
            store.speakers().map { it.toString() },
            voiceprint(),
            ledger.conversationEnds(),
            store.clips().mapNotNull { clip ->
                if (clip.isQuietReply() || clip.playbackOnly()) return@mapNotNull null
                val speakers = clip.getJSONArray("utterances").objects().map { it.getString("speaker") }
                if (speakers.isEmpty()) null else clip.audioClipId() to speakers
            },
        )
        return { speakers(snapshot, includeIgnored) }
    }

    private fun speakers(snapshot: SpeakerSnapshot, includeIgnored: Boolean): List<AudioSpeaker> {
        val visible = snapshot.speakers.map { JSONObject(it) }.map { it to isMeSpeaker(it, snapshot.voiceprint) }.filter { (it, me) ->
            (includeIgnored || !it.optBoolean("ignored")) && (me || it.optString("name").isNotEmpty() ||
                (includeIgnored && it.optBoolean("ignored")) ||
                AudioPolicy.candidate(it.getJSONArray("conversations").length(), it.getDouble("seconds")))
        }
        // Old clips still name voices that are no longer kept. Only look for samples we can show.
        // Playback rechecks retention under the lock if a file disappears during this read.
        val missing = visible.mapTo(hashSetOf()) { it.first.getString("id") }
        for ((clip, speakers) in snapshot.clipSpeakers) {
            if (missing.isEmpty()) break
            if (speakers.any(missing::contains) && store.exists(clip)) speakers.forEach(missing::remove)
        }
        return visible.map { (s, me) -> AudioSpeaker(s.getString("id"), me, s.optBoolean("ignored"),
            s.getInt("segments"), s.getDouble("seconds"), s.getString("id") !in missing,
            s.optString("name").takeIf(String::isNotEmpty), s.getJSONArray("conversations").length(),
            s.getJSONArray("conversations").let { ids ->
                (0 until ids.length()).mapNotNull { snapshot.conversationEnds[ids.getString(it)] }.maxOrNull()
            }) }
    }
}
