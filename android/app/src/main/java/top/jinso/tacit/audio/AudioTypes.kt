package top.jinso.tacit.audio

import org.json.JSONObject
import kotlin.math.sqrt

import top.jinso.tacit.sources.Sources

const val AUDIO_SOURCE = Sources.AUDIO
internal const val SAMPLE_RATE = 16000
internal const val AUDIO_CLIP_SECONDS = 30

internal data class Voiceprint(val vector: FloatArray, val threshold: Double)

internal fun JSONObject.voiceprint(): Voiceprint {
    val vector = getJSONArray("vector")
    require(vector.length() == 512)
    val values = FloatArray(vector.length()) { (vector.get(it) as Number).toFloat() }
    val threshold = (get("threshold") as Number).toDouble()
    require(values.all { it.isFinite() } && values.any { it != 0f } && threshold in 0.0..1.0)
    return Voiceprint(values, threshold)
}

internal enum class AudioCleanupProblem { RETRY, UNKNOWN_RANGE }

internal data class AudioRecordDeletion(val id: String, val sourceRef: String?)

internal data class AudioState(val recording: Boolean, val modelsReady: Boolean, val message: Int?,
    val saveGaps: List<AudioSaveGap> = emptyList(), val stopWarning: Int? = null, val starting: Boolean = false)
data class AudioClip(val id: String, val start: Long, val durationMs: Long, val analyzed: Boolean,
    val conversationId: String? = null)
data class AudioSpeaker(val id: String, val isMe: Boolean, val ignored: Boolean,
    val segments: Int, val seconds: Double, val sampleAvailable: Boolean,
    val name: String? = null, val conversations: Int = 0, val lastSeen: Long? = null)
enum class DeleteConversationAudioResult {
    DELETED,
    CHANGED,
    CLEANUP_PENDING,
    PREVIOUS_PENDING,
    ALREADY_TRANSCRIBED,
    NOT_FOUND,
}

enum class ManualTranscriptionStatus {
    QUEUED,
    RUNNING,
    FAILED,
}

/** Something the user said, recognized on this phone before the whole conversation may be transcribed. */
data class OwnWords(val start: Long, val end: Long, val text: String)

/** Display-only. These values never authorize transcription or modify retention. */
data class UntranscribedInfo(
    val firstCapture: Long,
    val mySpeechMillis: Long,
    val state: State,
    /** Oldest first. Stays on this phone: no record, no upload, nothing an AI tool or the search can read. */
    val ownWords: List<OwnWords> = emptyList(),
    val hasQuietReplies: Boolean = false,
    val kept: Boolean = false,
    val playbackOnly: Boolean = false,
) {
    // A failed part needs an action even if a different part is running.
    enum class State { PREVIEW_ONLY, WAITING, NO_WORDS, QUEUED, RETRYING, TRANSCRIBING, FAILED }
    val important get() = state != State.WAITING || mySpeechMillis > 0
    val pending get() = state == State.QUEUED || state == State.RETRYING ||
        state == State.TRANSCRIBING || state == State.FAILED
}

data class AudioConversation(
    val id: String,
    val start: Long,
    val end: Long,
    val clipIds: List<String>,
    val recordIds: List<String>,
    val audioAvailable: Boolean = false,
    val userConfirmed: Boolean = false,
    val transcribePending: Boolean = false,
    val hasUntranscribedClips: Boolean = false,
    val untranscribedAudioAvailable: Boolean = false,
    val untranscribedStart: Long? = null,
    val untranscribedEnd: Long? = null,
    val untranscribedClipIds: List<String> = emptyList(),
    val callWarning: CallAudioWarning? = null,
    val callWithoutText: Boolean = false,
    val untranscribedInfo: UntranscribedInfo? = null,
)

/** Pure policy, independently testable without microphone/native libraries. */
internal object AudioPolicy {
    // At 16 kHz CED needs 16 feature frames. Shorter inputs can throw inside the native runtime.
    fun canTag(samples: Int): Boolean = samples >= 2_480

    /** Output types that keep media out of the microphone; anything else counts as the phone's own speaker. */
    private val privateOutputs = setOf(
        android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET, android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        android.media.AudioDeviceInfo.TYPE_USB_HEADSET, android.media.AudioDeviceInfo.TYPE_HEARING_AID,
        26 /* TYPE_BLE_HEADSET */,
    )
    /**
     * AudioSet indices from class_labels_indices.csv. Calibrated on this phone's retained audio (2026-11-21): real
     * talking scored at most .29 for music-like classes, the voices that turned out to be songs mostly .4–.87.
     * Singing also scores high on Speech, so speech is not used to veto; talking over loud music is dropped too.
     */
    fun music(probabilities: Map<Int, Float>): Boolean =
        listOf(MUSIC, SINGING, SONG, VOCAL_MUSIC, POP_MUSIC).maxOf { probabilities[it] ?: 0f } >= .4f
    private const val SINGING = 27
    private const val MUSIC = 137
    private const val POP_MUSIC = 216
    private const val VOCAL_MUSIC = 254
    private const val SONG = 266
    /** The phone playing video or music aloud would be recorded as other people's voices, so capture pauses. */
    fun speakerPlayback(musicActive: Boolean, outputTypes: Collection<Int>, routed: Collection<Int> = emptyList()) =
        musicActive && if (routed.isNotEmpty()) routed.any { it !in privateOutputs }
        else outputTypes.none { it in privateOutputs }
    fun candidate(conversations: Int, seconds: Double) = (conversations >= 2 && seconds >= 15) || seconds >= 45
    fun adjacent(previousEnd: Long, nextStart: Long, previousContext: String, context: String) =
        previousContext == context && nextStart >= previousEnd && nextStart - previousEnd <= CONVERSATION_GAP_MS
    const val CONVERSATION_GAP_MS = 600_000L
    /**
     * Speech counted as "me" across a conversation must add up to [ME_PRESENT_SECONDS]. On 2026-11-23 a game the user
     * never heard put 11.7 s of short lines on voices matching the Mac voiceprint (center .605, as close as the
     * user's real talks at .55–.59); the user's real conversations had 53–87 s.
     */
    fun mePresent(meSeconds: Double) = meSeconds >= ME_PRESENT_SECONDS
    const val ME_PRESENT_SECONDS = 20.0
    fun conversationAllowed(
        meMarked: Boolean,
        mePresentInRetainedAudio: Boolean,
        allowed: Boolean,
        userConfirmed: Boolean = false,
    ) = allowed && (userConfirmed || (meMarked && mePresentInRetainedAudio))
    fun unit(v: FloatArray): FloatArray {
        require(v.isNotEmpty() && v.all { it.isFinite() }) { "Invalid speaker embedding" }
        val norm = sqrt(v.sumOf { it.toDouble() * it })
        require(norm > 1e-8) { "Empty speaker embedding" }
        return FloatArray(v.size) { (v[it] / norm).toFloat() }
    }
    fun cosine(a: FloatArray, b: FloatArray): Double =
        if (a.size != b.size || a.isEmpty()) -1.0 else a.indices.sumOf { a[it].toDouble() * b[it] }
    // Retention includes the instant exactly N days after the first recorded sample.
    fun expiresAt(start: Long, days: Int): Long? {
        if (days <= 0) return null
        val duration = days * 86_400_000L + 1
        return if (start <= Long.MAX_VALUE - duration) start + duration else null
    }
    fun expired(start: Long, now: Long, days: Int) = expiresAt(start, days)?.let { now >= it } == true

    /** Zero means the change can be saved without asking to delete existing original audio. */
    fun shorteningDeletionCount(currentDays: Int, newDays: Int, now: Long, clipStarts: Sequence<Long>): Int {
        if (newDays == 0 || (currentDays > 0 && newDays >= currentDays)) return 0
        return clipStarts.count { expired(it, now, newDays) }
    }
}
