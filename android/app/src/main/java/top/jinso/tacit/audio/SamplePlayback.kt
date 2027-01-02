package top.jinso.tacit.audio

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject

/** A cancelled or superseded read must never start playing when it finally leaves the disk queue. */
internal class SamplePlayback {
    class Request(val speakerId: String, val owner: Any?, val transcript: TranscriptAudio?)

    private val currentSpeaker = MutableStateFlow<String?>(null)
    val speaker = currentSpeaker.asStateFlow()
    private var active: Request? = null
    private var release: (() -> Unit)? = null
    private var clipId: String? = null
    private var tailId: String? = null

    @Synchronized fun selectClip(request: Request, id: String, tail: String? = null) {
        if (active === request) {
            clipId = id
            tailId = tail
        }
    }

    @Synchronized fun playingTail(): String? = tailId

    @Synchronized fun playingClip(includeTranscript: Boolean = true): String? =
        clipId.takeIf { includeTranscript || active?.transcript == null }

    @Synchronized fun toggle(id: String, owner: Any? = null, transcript: TranscriptAudio? = null): Request? {
        val alreadyPlaying = active?.speakerId == id
        stop()
        if (alreadyPlaying) return null
        return Request(id, owner, transcript).also {
            active = it
            clipId = transcript?.clipId
            currentSpeaker.value = id
        }
    }

    @Synchronized fun isActive(request: Request): Boolean = active === request

    @Synchronized fun stopOwned(owner: Any) {
        if (active?.owner === owner) stop()
    }

    @Synchronized fun stopBackupLine() {
        if (active?.transcript != null && active?.speakerId?.startsWith("backup:") == true) stop()
    }

    @Synchronized fun stopArchiveLine() {
        if (active?.transcript != null && active?.speakerId?.startsWith("archive:") == true) stop()
    }

    @Synchronized fun stopSample() {
        if (active?.transcript == null) stop()
    }

    @Synchronized fun stopSampleUsing(matches: (String) -> Boolean) {
        if (active?.transcript == null && (clipId?.let(matches) == true || tailId?.let(matches) == true)) stop()
    }

    @Synchronized fun stopClip(id: String) {
        if (clipId == id || tailId == id) stop()
    }

    @Synchronized fun stopTranscript(matches: (TranscriptAudio) -> Boolean) {
        if (active?.transcript?.let(matches) == true) stop()
    }

    @Synchronized fun play(request: Request, start: () -> Unit, close: () -> Unit) {
        if (active !== request) {
            close()
            return
        }
        release = close
        start()
    }

    @Synchronized fun finish(request: Request) {
        if (active === request) stop()
    }

    @Synchronized fun stop() {
        active = null
        clipId = null
        tailId = null
        currentSpeaker.value = null
        val close = release
        release = null
        close?.invoke()
    }
}

internal data class SpeakerSample(val clipId: String, val from: Int, val until: Int, val tail: AudioContinuation?) {
    fun read(store: AudioStore): FloatArray {
        val pcm = store.pcm(clipId)
        return try { store.joinAudio(pcm, from, until, tail) } finally { pcm.fill(0f) }
    }
}

internal fun pickSpeakerSample(clips: List<JSONObject>, speaker: String, exists: (String) -> Boolean): SpeakerSample? {
    val byId = clips.associateBy { it.audioClipId() }
    var bestSingle: SpeakerSample? = null
    var bestSingleLength = 0
    var bestFragment: SpeakerSample? = null
    var lookingForFallback = false
    val limit = SAMPLE_RATE * 10
    for (clip in clips.asReversed()) {
        if (clip.isQuietReply()) continue
        val clipId = clip.audioClipId()
        if (!exists(clipId)) continue
        for (row in clip.getJSONArray("utterances").objects()) {
            if (row.getString("speaker") != speaker) continue
            val from = row.getInt("start") + row.quietLead()
            val length = minOf(clip.getInt("samples") - from, row.detectedLength())
            if (length <= 0) continue
            val sample = SpeakerSample(clipId, from, from + minOf(length, limit), null)
            if (!lookingForFallback) {
                val tail = retainedContinuation(clip, row, byId, exists)
                if (tail != null || !row.has("nextAudio")) {
                    val extra = minOf(limit - (sample.until - from), tail?.samples ?: 0)
                    return sample.copy(tail = tail?.copy(samples = extra)?.takeIf { extra > 0 })
                }
                lookingForFallback = true
            }
            if (!row.has("nextAudio") && length >= MIN_VOICE_SAMPLES) {
                if (length > bestSingleLength) {
                    bestSingle = sample
                    bestSingleLength = length
                }
            } else if (sample.until - from > (bestFragment?.let { it.until - it.from } ?: 0)) {
                bestFragment = sample
            }
        }
    }
    return bestSingle ?: bestFragment
}
