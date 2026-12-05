package top.jinso.tacit.audio

import org.json.JSONObject

internal data class PublishedAudioPreview(val clipIds: Set<String>, val bytes: Long)

internal data class AudioCleanupProtection(
    val activeSince: Long? = null,
    val playingClip: String? = null,
    val busyConversations: Set<String> = emptySet(),
    val playingTail: String? = null,
) {
    fun blocks(clip: JSONObject): Boolean = clip.optString("id") == playingClip || clip.optString("id") == playingTail ||
        clip.optString("conversation") in busyConversations || activeSince?.let {
            clip.audioEnd() >= it
        } == true
}

/**
 * Whether audio without a published transcript still needs the user's voice in the rest of its conversation. Noise that
 * has been transcribed does not: counting it left 240 MB of some 3 GB of transcribed audio reclaimable.
 */
internal fun awaitsTranscript(clip: JSONObject, protection: AudioCleanupProtection): Boolean {
    if (protection.blocks(clip)) return true
    val utterances = clip.optJSONArray("utterances")?.objects().orEmpty()
    return utterances.isEmpty() || utterances.any { !it.optBoolean("done") }
}

internal fun JSONObject.audioEnd() = getLong("start") + getInt("samples") * 1000L / SAMPLE_RATE

/** A clip and its matching publication must both have committed. A record on one utterance proves only that row. */
internal fun publishedAudioClip(
    clip: JSONObject,
    transcripts: List<JSONObject>,
    hasLocalRecord: (clipId: String, recordId: String) -> Boolean,
): Boolean {
    val id = clip.getString("id")
    val conversation = clip.optString("conversation")
    val utterances = clip.optJSONArray("utterances")?.objects().orEmpty()
    if (!microphoneClip(clip) || clip.optBoolean("pendingImport") || !clip.optBoolean("analyzed") ||
        conversation.isEmpty() || utterances.isEmpty() || utterances.any {
            !it.optBoolean("done") || it.has("text") || it.optString("record").isEmpty()
        }) return false

    val byRecord = utterances.groupBy { it.getString("record") }
    return transcripts.size == byRecord.size && transcripts.all { transcript ->
        val record = transcript.getString("recordId")
        val rows = transcript.optJSONArray("utterances")?.objects().orEmpty()
        val expected = byRecord[record] ?: return@all false
        transcript.optString("conversationId") == conversation && rows.size == expected.size &&
            rows.any { it.optString("text").any(Char::isLetterOrDigit) } &&
            rows.zip(expected).all { (saved, original) ->
                saved.opt("text") is String && saved.getInt("start") == original.getInt("start") &&
                    saved.getInt("length") == original.getInt("length") &&
                    saved.getString("speaker") == original.getString("speaker") &&
                    saved.audioContinuation() == original.audioContinuation()
            } && hasLocalRecord(id, record)
    } && transcripts.map { it.getString("recordId") }.toSet() == byRecord.keys
}
