package top.jinso.tacit.audio

import java.io.DataInputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.ShortBuffer

internal data class CallSession(val uid: Int, val micSession: Int)

/** A ringtone can have a voice player. Playback and input must belong to the same selected app. */
internal data class CallSignals(
    val communication: Boolean,
    val player: Int?,
    val microphone: CallSession?,
    val micSilenced: Boolean,
    val conflictingVoice: Boolean,
) {
    val connected get() = communication && player != null && player == microphone?.uid && !micSilenced && !conflictingVoice
    val idle get() = !communication && player == null && microphone == null && !conflictingVoice
    fun matches(session: CallSession) = connected && microphone == session
}

/** One observation of Android audio state. No content, recording history or package names. */
internal class CallObservation(private val selected: Set<Int>) {
    private var microphone: CallSession? = null
    private var player: Int? = null
    private var silenced = false
    private var conflict = false

    fun recording(uid: Int, session: Int, muted: Boolean, communicationSource: Boolean) {
        if (uid !in selected) {
            // Ordinary microphones include Tacit's own daily recorder.
            if (communicationSource && !muted) conflict = true
            return
        }
        val match = CallSession(uid, session)
        if (microphone != null && microphone != match) conflict = true
        microphone = match
        silenced = silenced || muted
    }

    fun voicePlayer(uid: Int) {
        if (uid !in selected || player != null && player != uid) conflict = true
        player = uid
    }

    fun signals(communication: Boolean, phone: Boolean) = CallSignals(communication, player, microphone, silenced,
        phone || conflict || (microphone != null && player != null && microphone?.uid != player))
}

/** Require idle after opt-in or a conflict. Between clean calls we can also
 * see a different client's player come up alone before it opens its input.
 * A focus request can only yield the daily mic, never arm capture. */
internal class CallGate {
    private var armed = false
    private var candidate: CallSession? = null
    private var previousCall: CallSession? = null
    private var transferFrom: Int? = null
    private var nextPlayer: Int? = null
    private var quietSince: Long? = null
    private var lastVoice = 0L
    private var request: Int? = null
    private var requestedAt = 0L
    private var requestAnswered = false
    var yieldTo: Int? = null
        private set

    // Closing the playback tap can take longer than a player switch.
    // Preserve the first mismatch, including a conflict that might disappear
    // before the waiting loop runs again. It cannot count as an answer.
    fun continues(
        session: CallSession, signals: CallSignals, now: Long = System.nanoTime() / 1_000_000,
    ): Boolean {
        if (signals.matches(session)) return true
        observeTransition(signals, now)
        return false
    }

    fun start(
        signals: CallSignals, now: Long = System.nanoTime() / 1_000_000, pendingVoice: Int? = null,
    ): CallSession? {
        observeTransition(signals, now)
        yieldMicrophone(signals, now, pendingVoice)
        val mic = signals.microphone.takeIf { signals.connected && (armed || signals.player == nextPlayer) }
        if (mic != null && mic == candidate) {
            armed = false
            previousCall = mic
            transferFrom = mic.uid
            nextPlayer = null
            if (request == mic.uid) requestAnswered = true
            quietSince = null
            candidate = null
            return mic
        }
        candidate = mic
        return null
    }

    private fun yieldMicrophone(signals: CallSignals, now: Long, pendingVoice: Int?) {
        if (pendingVoice != request) {
            request = pendingVoice
            requestedAt = now
            requestAnswered = request != null && request == previousCall?.uid
        }
        // DingTalk starts a voice player before acquiring the microphone. Give the
        // input back at that point, without authorizing a call or recording a ringtone.
        // Replacing the ringback player can temporarily clear BOTH the player and
        // MODE_IN_COMMUNICATION. Wait for a stable gap before reopening the daily mic.
        val waitingForCall = armed || transferFrom != null
        when {
            // A conflict blocks recording. It must not hand the input back
            // to the daily recorder between two still-active voice clients.
            signals.conflictingVoice -> if (previousCall == null) yieldTo = null
            signals.communication && signals.player != null &&
                (waitingForCall || previousCall != null || signals.player == yieldTo) -> {
                yieldTo = signals.player
                lastVoice = now
            }
            // When another app calls during a meeting, keep the input free across the
            // idle gap. An abandoned focus request with no player must not block daily
            // recording indefinitely. This bound never shortens an actual call.
            pendingVoice != null && !requestAnswered && (waitingForCall || yieldTo != null) && now - requestedAt < 60_000 -> {
                yieldTo = pendingVoice
                lastVoice = now
            }
            signals.communication && yieldTo != null && signals.microphone?.uid == yieldTo -> lastVoice = now
            previousCall == null && now - lastVoice >= QUIET_MS -> yieldTo = null
        }
    }

    private fun observeTransition(s: CallSignals, now: Long) {
        // The worker does not poll the gate during a call. Time the gap
        // from the first observed loss, not the last pre-call poll.
        previousCall?.let { previous ->
            val voice = s.communication && (s.player != null || s.microphone != null)
            val paired = s.player != null && s.microphone != null
            if (s.microphone == previous || voice || paired) {
                quietSince = null
            } else {
                val since = quietSince ?: now.also { quietSince = it }
                if (now - since >= QUIET_MS) previousCall = null
            }
        }
        if (s.idle || s.conflictingVoice) {
            armed = s.idle
            transferFrom = null
            nextPlayer = null
            return
        }
        // A route change can briefly look idle. The same client cannot
        // authorize itself again just by recreating its player or input.
        if (s.connected && s.player == previousCall?.uid) armed = false
        // Android can switch modes while the old input is still retiring.
        // Remember the old UID even if a stale mode outlasts the reservation.
        // Require a different player alone, then two matches with its own input.
        val previousApp = transferFrom ?: return
        val current = s.microphone?.uid
        val incoming = s.player?.takeIf { s.communication && it != previousApp }
        // Once a different mic is already up, its later mute/unmute or route
        // change cannot supply the missing answer edge.
        if (current != null && current != previousApp && (current != nextPlayer || incoming != current)) {
            transferFrom = null
            nextPlayer = null
            return
        }
        nextPlayer = if (current == previousApp) null else incoming
    }

    private companion object {
        const val QUIET_MS = 500L
    }
}

internal const val CALL_FRAME = SAMPLE_RATE / 50 // 20 ms
internal const val CALL_BYTES = CALL_FRAME * 2 * Short.SIZE_BYTES
internal const val WAITING = 0
internal const val BEGIN = 1
internal const val SAMPLES = 2
internal const val END = 3
internal const val PREPARE = 5

internal enum class CallLevels { Both, MicrophoneOnly, PlaybackOnly, Quiet, TooShort }

/** Count significant, varying signal in each original channel, before mixing.
 * Five 20 ms frames above roughly -60 dBFS reject isolated clicks and DC bias.
 * These are level hints, not proof of speech, speakers or intelligibility.
 */
private class ChannelActivity {
    private var frames = 0
    val detected get() = frames >= 5

    fun add(pcm: ShortBuffer, offset: Int) {
        if (detected) return
        var sum = 0L
        var squares = 0L
        repeat(CALL_FRAME) {
            val sample = pcm[offset + it].toLong()
            sum += sample
            squares += sample * sample
        }
        if (squares * CALL_FRAME - sum * sum >= 32L * 32 * CALL_FRAME * CALL_FRAME) frames++
    }
}

/**
 * Only the foreground recorder can accept a call. Each packet holds a near and a far
 * 20 ms frame; the source never sees the phone's storage or the audio database key.
 */
internal class CallTrialAudio(
    private val enabled: () -> Boolean,
    private val begin: (uid: Int) -> Unit,
    private val keepTail: () -> Boolean = enabled,
    private val waiting: (uid: Int?) -> Unit = {},
    private val save: (pcm: ShortArray, firstFrame: Long, final: Boolean) -> Unit,
) {
    fun receive(stream: InputStream): CallLevels {
        val microphone = ChannelActivity()
        val playback = ChannelActivity()
        val input = DataInputStream(stream)
        val packet = ByteArray(CALL_BYTES)
        val pcm = ByteBuffer.wrap(packet).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val clip = ShortArray(SAMPLE_RATE * AUDIO_CLIP_SECONDS)
        var connected = false
        var used = 0
        var first = 0L
        try {
            while (enabled()) {
                val op = input.readUnsignedByte()
                if (!enabled()) break
                when (op) {
                    WAITING, PREPARE -> {
                        check(!connected)
                        val source = if (op == PREPARE) input.readInt().also { check(it > 0) } else null
                        if (enabled()) waiting(source)
                    }
                    BEGIN -> {
                        check(!connected)
                        val uid = input.readInt()
                        check(uid > 0 && enabled())
                        begin(uid)
                        connected = true
                    }
                    SAMPLES -> {
                        check(connected)
                        input.readFully(packet)
                        if (!enabled()) break
                        microphone.add(pcm, 0)
                        playback.add(pcm, CALL_FRAME)
                        for (i in 0 until CALL_FRAME) {
                            val sum = pcm[i] + pcm[CALL_FRAME + i]
                            clip[used++] = sum.coerceIn(-32768, 32767).toShort()
                        }
                        packet.fill(0)
                        if (used == clip.size) {
                            used = 0
                            save(clip, first, false)
                            first += clip.size
                            clip.fill(0)
                        }
                    }
                    END -> {
                        check(connected)
                        break
                    }
                    else -> error("Invalid call frame")
                }
            }
        } finally {
            packet.fill(0)
            // As with the microphone, a complete frame in a short tail can finish an earlier word.
            try {
                if (used > 0 && (first > 0L || used >= MIN_VOICE_SAMPLES) && keepTail()) {
                    val tail = clip.copyOf(used)
                    try { save(tail, first, true) } finally { tail.fill(0) }
                }
            } finally { clip.fill(0) }
        }
        return when {
            first == 0L && used < MIN_VOICE_SAMPLES -> CallLevels.TooShort
            microphone.detected && playback.detected -> CallLevels.Both
            microphone.detected -> CallLevels.MicrophoneOnly
            playback.detected -> CallLevels.PlaybackOnly
            else -> CallLevels.Quiet
        }
    }
}
