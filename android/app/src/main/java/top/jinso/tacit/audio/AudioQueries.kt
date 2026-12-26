package top.jinso.tacit.audio

import org.json.JSONObject

internal data class AudioStorageUsage(
    val clips: Int, val hasVoiceprints: Boolean, val packedModels: Boolean = false,
    private val hasUnindexedAudio: Boolean = false,
) {
    val canClear: Boolean get() = clips > 0 || hasVoiceprints
    val canRestore: Boolean get() = clips > 0 || packedModels || hasUnindexedAudio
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
        return AudioStorageUsage(count, voiceprint() != null || store.speakers().isNotEmpty(),
            hasUnindexedAudio = count == 0 && store.hasUnindexedAudio())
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

    fun listSpeakers(includeIgnored: Boolean = false, lock: Any = this): List<AudioSpeaker> {
        val snapshot = synchronized(lock) {
            // These can persist expiry or upgrade old clip and voice metadata.
            store.prune(retentionDays())
            ledger.prepare()
            SpeakerSnapshot(
                store.speakers().map { it.toString() },
                voiceprint(),
                ledger.conversationEnds(),
                store.clips().mapNotNull { clip ->
                    val speakers = clip.getJSONArray("utterances").objects().map { it.getString("speaker") }
                    if (speakers.isEmpty()) null else clip.audioClipId() to speakers
                },
            )
        }
        val sampled = HashSet<String>()
        // A playback request rechecks retention under the lock, so a clip removed during this read is safe.
        for ((clip, speakers) in snapshot.clipSpeakers) {
            if (speakers.any { it !in sampled } && store.exists(clip)) sampled += speakers
        }
        return snapshot.speakers.map { JSONObject(it) }.map { it to isMeSpeaker(it, snapshot.voiceprint) }.filter { (it, me) ->
            (includeIgnored || !it.optBoolean("ignored")) && (me || it.optString("name").isNotEmpty() ||
                (includeIgnored && it.optBoolean("ignored")) ||
                AudioPolicy.candidate(it.getJSONArray("conversations").length(), it.getDouble("seconds")))
        }.map { (s, me) -> AudioSpeaker(s.getString("id"), me, s.optBoolean("ignored"),
            s.getInt("segments"), s.getDouble("seconds"), s.getString("id") in sampled,
            s.optString("name").takeIf(String::isNotEmpty), s.getJSONArray("conversations").length(),
            s.getJSONArray("conversations").let { ids ->
                (0 until ids.length()).mapNotNull { snapshot.conversationEnds[ids.getString(it)] }.maxOrNull()
            }) }
    }
}
