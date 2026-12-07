package top.jinso.tacit.audio

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** A cancelled or superseded read must never start playing when it finally leaves the disk queue. */
internal class SamplePlayback {
    class Request(val speakerId: String, val owner: Any?, val transcript: TranscriptAudio?)

    private val currentSpeaker = MutableStateFlow<String?>(null)
    val speaker = currentSpeaker.asStateFlow()
    private var active: Request? = null
    private var release: (() -> Unit)? = null
    private var clipId: String? = null

    @Synchronized fun selectClip(request: Request, id: String) {
        if (active === request) clipId = id
    }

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

    @Synchronized fun stopSample() {
        if (active?.transcript == null) stop()
    }

    @Synchronized fun stopClip(id: String) {
        if (clipId == id) stop()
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
        currentSpeaker.value = null
        val close = release
        release = null
        close?.invoke()
    }
}
