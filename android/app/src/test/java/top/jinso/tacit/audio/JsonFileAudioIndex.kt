package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import javax.crypto.SecretKey

/**
 * JVM stand-in for the SQLCipher index (SQLCipher needs Android). Every call reads the file and every write
 * replaces it with a rename, so separate store instances (separate "processes") see the same committed state and
 * an interrupted write leaves the previous one. The real database runs in the device tests.
 */
internal class JsonFileAudioIndex(private val file: File) : AudioIndexDb {
    private data class State(
        val clips: LinkedHashMap<String, ClipRow>, val speakers: LinkedHashMap<String, SpeakerRow>,
        val transcripts: LinkedHashMap<String, TranscriptRow>, val conversations: LinkedHashMap<String, ConversationRow>,
        val state: LinkedHashMap<String, String>,
    )

    init {
        if (!file.exists()) save(State(linkedMapOf(), linkedMapOf(), linkedMapOf(), linkedMapOf(), linkedMapOf()))
    }

    private fun load(): State {
        val doc = JSONObject(file.readText())
        fun <T> rows(name: String, row: (JSONObject) -> T, key: (T) -> String) =
            doc.getJSONArray(name).objects().map(row).associateByTo(LinkedHashMap(), key)
        return State(
            rows("clips", { ClipRow(it.getString("id"), it.getLong("start"), it.getString("conversation"), it.getString("json")) }) { it.id },
            rows("speakers", { SpeakerRow(it.getString("id"), it.getLong("order"), it.getString("json")) }) { it.id },
            rows("transcripts", { TranscriptRow(it.getString("recordId"), it.getString("clipId"), it.getString("conversationId"),
                it.getLong("start"), it.getLong("end"), it.getString("json")) }) { it.recordId },
            rows("conversations", { ConversationRow(it.getString("id"), it.getString("json")) }) { it.id },
            doc.getJSONObject("state").let { s -> s.keys().asSequence().associateWithTo(LinkedHashMap()) { s.getString(it) } },
        )
    }

    private fun save(state: State) {
        val doc = JSONObject()
            .put("clips", JSONArray(state.clips.values.map { JSONObject().put("id", it.id).put("start", it.start)
                .put("conversation", it.conversation).put("json", it.json) }))
            .put("speakers", JSONArray(state.speakers.values.map { JSONObject().put("id", it.id).put("order", it.order)
                .put("json", it.json) }))
            .put("transcripts", JSONArray(state.transcripts.values.map { JSONObject().put("recordId", it.recordId)
                .put("clipId", it.clipId).put("conversationId", it.conversationId).put("start", it.start)
                .put("end", it.end).put("json", it.json) }))
            .put("conversations", JSONArray(state.conversations.values.map { JSONObject().put("id", it.id).put("json", it.json) }))
            .put("state", JSONObject(state.state as Map<*, *>))
        val temp = File(file.path + ".tmp")
        temp.writeText(doc.toString())
        check(temp.renameTo(file))
    }

    override fun read(): AudioIndexRows {
        val s = load()
        return AudioIndexRows(
            s.clips.values.withIndex().sortedWith(compareBy({ it.value.start }, { it.index })).map { it.value },
            s.speakers.values.sortedWith(compareBy({ it.order }, { it.id })),
            s.transcripts.values.toList(), s.conversations.values.toList(), s.state.toSortedMap(),
        )
    }

    override fun heads(): List<TranscriptHead> = load().transcripts.values.mapIndexed { n, it ->
        TranscriptHead(n.toLong(), it.recordId, it.clipId, it.conversationId, it.start, it.end)
    }

    override fun clips(ids: Collection<String>): Map<String, ClipRow> = load().clips.filterKeys { it in ids }
    override fun transcripts(ids: Collection<String>): Map<String, TranscriptRow> = load().transcripts.filterKeys { it in ids }

    override fun write(change: AudioIndexChange) {
        if (change.isEmpty) return
        val s = load()
        if (change.clearClips) s.clips.clear()
        if (change.clearSpeakers) s.speakers.clear()
        change.removedClips.forEach(s.clips::remove)
        change.removedSpeakers.forEach(s.speakers::remove)
        change.removedTranscripts.forEach(s.transcripts::remove)
        change.removedConversations.forEach(s.conversations::remove)
        s.clips.putAll(change.clips)
        s.speakers.putAll(change.speakers)
        s.transcripts.putAll(change.transcripts)
        s.conversations.putAll(change.conversations)
        for ((key, json) in change.state) if (json == null) s.state.remove(key) else s.state[key] = json
        save(s)
    }

    override fun counts(): Map<String, Int> = load().let {
        mapOf("clips" to it.clips.size, "speakers" to it.speakers.size, "transcripts" to it.transcripts.size,
            "conversations" to it.conversations.size, "state" to it.state.size)
    }

    /** What the next checkpoints report; a test sets false to act like a reader blocking the log. */
    var checkpoints = true
    override fun checkpoint() = checkpoints

    override fun close() = Unit
}

/** An audio store on the JVM: real files and AES, the JSON stand-in for the index database, no directory fsync. */
internal fun jvmAudioStore(
    dir: File, key: (File) -> SecretKey, beforeRemoveClip: (String) -> Unit = {},
    voiceSweepAllowed: () -> Boolean = { true }, segmentIdle: () -> Boolean = { true },
    migrationProbe: (String) -> Unit = {},
) = EncryptedAudioStore(dir, key, beforeRemoveClip, voiceSweepAllowed, segmentIdle,
    { file, _, _ -> JsonFileAudioIndex(file) }, {}, migrationProbe)
