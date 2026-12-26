package top.jinso.tacit.audio

import java.io.DataInputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.ShortBuffer

internal data class CallSession(val uid: Int, val micSession: Int?)

/** A ringtone can have a voice player. Playback and input must belong to the same selected app. */
internal data class CallSignals(
    val communication: Boolean,
    val player: Int?,
    val microphone: CallSession?,
    val micSilenced: Boolean,
    val conflictingVoice: Boolean,
    val playerId: Int? = null,
) {
    val connected get() = communication && player != null && player == microphone?.uid && !micSilenced && !conflictingVoice
    val idle get() = !communication && player == null && microphone == null && !conflictingVoice
    fun matches(session: CallSession) = connected && microphone == session
    fun listening(): ListenOffer? {
        if (!communication || conflictingVoice || player == null || playerId == null ||
            microphone != null && (microphone.uid != player || !micSilenced)) return null
        return ListenOffer(player, playerId)
    }
}

/** One observation of Android audio state. No content, recording history or package names. */
internal class CallObservation(private val selected: Set<Int>) {
    private var microphone: CallSession? = null
    private var player: Int? = null
    private var playerId: Int? = null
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

    fun voicePlayer(uid: Int, id: Int? = null) {
        if (uid !in selected || player != null && player != uid) conflict = true
        // Multiple players under one UID cannot identify a single listen-only meeting.
        playerId = if (player == null) id?.takeIf { it > 0 } else null
        player = uid
    }

    fun signals(communication: Boolean, phone: Boolean) = CallSignals(communication, player, microphone, silenced,
        phone || conflict || (microphone != null && player != null && microphone?.uid != player), playerId)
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
    private var listening: ListenOffer? = null
    private var listeningSince = 0L
    var listenOffer: ListenOffer? = null
        private set

    // The same Android signals describe both ringback and a meeting joined without a microphone.
    // A delay only suppresses fleeting prompts. It never authorizes a recording.
    fun acceptListening(offer: ListenOffer, signal: CallSignals, now: Long): CallSession? {
        val valid = offer === listenOffer && signal.listening() == offer
        listening = null
        listenOffer = null
        if (!valid) {
            observeTransition(signal, now)
            return null
        }
        return answered(CallSession(offer.uid, null))
    }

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
        val remote = signals.listening()?.takeIf { (armed || it.uid == nextPlayer) && it.uid != previousCall?.uid }
        if (remote != listening) {
            listening = remote
            listeningSince = now
        }
        listenOffer = listening?.takeIf { now - listeningSince >= 3_000 }
        val mic = signals.microphone.takeIf { signals.connected && (armed || signals.player == nextPlayer) }
        if (mic != null && mic == candidate) return answered(mic)
        candidate = mic
        return null
    }

    private fun answered(session: CallSession): CallSession {
        armed = false
        previousCall = session
        transferFrom = session.uid
        nextPlayer = null
        if (request == session.uid) requestAnswered = true
        quietSince = null
        candidate = null
        return session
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
internal const val LISTEN_SAMPLES = 6
internal const val HOLD = 7
internal const val GAP = 8
internal const val CUT = 9
internal const val OFFER = 10
internal const val INPUT_LOST = 11
internal const val MIC_RELEASED = 12
internal const val MAX_GAP_FRAMES = 250 // A longer outage cannot be hidden in a resumed recording.

internal enum class CallLevels { Both, Listening, MicrophoneOnly, PlaybackOnly, Partial, Quiet, TooShort }
internal enum class CallChannels { Duplex, Listening, MicReleased }

/** Count significant, varying signal in each original channel, before mixing.
 * Require at least five varying frames and more evidence as a call gets longer.
 * Track sustained one-sided stretches even after both channels have been heard.
 * These are level hints, not proof of speech, speakers or intelligibility.
 */
private class ChannelActivity {
    var expected = 0L
        private set
    private var frames = 0L
    private var quiet = 0L
    private var opposite = 0L
    var dropout = false
        private set
    val detected get() = frames >= (expected / 200).coerceIn(5L, 50L)

    fun add(pcm: ShortBuffer, offset: Int): Boolean {
        expected++
        var sum = 0L
        var squares = 0L
        repeat(CALL_FRAME) {
            val sample = pcm[offset + it].toLong()
            sum += sample
            squares += sample * sample
        }
        if (squares * CALL_FRAME - sum * sum < 32L * 32 * CALL_FRAME * CALL_FRAME) return false
        frames++
        return true
    }

    fun compare(present: Boolean, other: Boolean) {
        if (present) {
            quiet = 0
            opposite = 0
        } else {
            quiet++
            if (other) opposite++
            // Two minutes with no signal here, at least five seconds on the other lane.
            if (quiet >= 6_000 && opposite >= 250) dropout = true
        }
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
    private val offer: (ListenOffer) -> Unit = { error("Unexpected offer") },
    private val channels: (CallChannels) -> Unit = {},
    private val beforeBlock: (firstFrame: Long) -> Unit = {},
    private val save: (pcm: ShortArray, firstFrame: Long, final: Boolean) -> Unit,
) {
    fun receive(stream: InputStream): CallLevels {
        val microphone = ChannelActivity()
        val playback = ChannelActivity()
        val input = DataInputStream(stream)
        val packet = ByteArray(CALL_BYTES)
        val pcm = ByteBuffer.wrap(packet).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        // The receiver can wait all day. Allocate the recording block only for an accepted call.
        var clip: ShortArray? = null
        var mode = CallChannels.Duplex
        var gap = 0
        var pendingGap = 0
        var lost = false
        var inputLost = false
        var quietFrames = 0
        var extendedSilence = false
        var received = 0L
        var used = 0
        var first = 0L
        fun flushFull(block: ShortArray) {
            if (used != block.size) return
            used = 0
            save(block, first, false)
            first += block.size
            block.fill(0)
        }
        try {
            while (enabled()) {
                val op = input.readUnsignedByte()
                if (!enabled()) break
                when (op) {
                    WAITING, PREPARE -> {
                        check(clip == null)
                        val source = if (op == PREPARE) input.readInt().also { check(it > 0) } else null
                        if (enabled()) waiting(source)
                    }
                    OFFER -> {
                        check(clip == null)
                        val request = ListenOffer(input.readInt(), input.readInt())
                        check(request.uid > 0 && request.playerId > 0 && enabled())
                        offer(request)
                    }
                    BEGIN -> {
                        check(clip == null)
                        val uid = input.readInt()
                        check(uid > 0 && enabled())
                        begin(uid)
                        clip = ShortArray(SAMPLE_RATE * AUDIO_CLIP_SECONDS)
                    }
                    HOLD -> check(clip != null)
                    MIC_RELEASED -> {
                        check(clip != null)
                        mode = CallChannels.MicReleased
                        channels(mode)
                    }
                    INPUT_LOST -> {
                        check(clip != null)
                        inputLost = true
                    }
                    GAP -> {
                        check(clip != null && pendingGap == 0)
                        val length = input.readUnsignedShort()
                        check(length in 1..MAX_GAP_FRAMES)
                        pendingGap = length
                    }
                    SAMPLES, LISTEN_SAMPLES -> {
                        val block = checkNotNull(clip)
                        if (used == 0) beforeBlock(first)
                        input.readFully(packet)
                        if (!enabled()) break
                        // A gap counts only between received packets. A hangup or a broken
                        // pipe while waiting can never create a new, silent recording.
                        if (pendingGap > 0) {
                            gap += pendingGap
                            if (received > 0) repeat(pendingGap) {
                                if (used == 0) beforeBlock(first)
                                used += CALL_FRAME
                                flushFull(block)
                            }
                            pendingGap = 0
                            if (used == 0) beforeBlock(first)
                        }
                        val remoteOnly = op == LISTEN_SAMPLES || mode == CallChannels.MicReleased
                        if (mode != CallChannels.MicReleased && remoteOnly != (mode == CallChannels.Listening)) {
                            mode = if (remoteOnly) CallChannels.Listening else CallChannels.Duplex
                            channels(mode)
                        }
                        received += CALL_FRAME
                        val near = !remoteOnly && microphone.add(pcm, 0)
                        val far = playback.add(pcm, CALL_FRAME)
                        if (near || far) quietFrames = 0
                        else if (++quietFrames >= 6_000) extendedSilence = true
                        // A deliberate mute is not a silent interval on an expected input.
                        microphone.compare(near || remoteOnly, far)
                        playback.compare(far, near)
                        for (i in 0 until CALL_FRAME) {
                            val sum = (if (remoteOnly) 0 else pcm[i].toInt()) + pcm[CALL_FRAME + i]
                            block[used++] = sum.coerceIn(-32768, 32767).toShort()
                        }
                        packet.fill(0)
                        flushFull(block)
                    }
                    END, CUT -> {
                        check(clip != null)
                        lost = op == CUT
                        break
                    }
                    else -> error("Invalid call frame")
                }
            }
        } finally {
            packet.fill(0)
            // As with the microphone, a complete frame in a short tail can finish an earlier word.
            try {
                if (used > 0 && (first > 0L || received >= MIN_VOICE_SAMPLES) && keepTail()) {
                    val tail = checkNotNull(clip).copyOf(used)
                    try { save(tail, first, true) } finally { tail.fill(0) }
                }
            } finally { clip?.fill(0) }
        }
        return when {
            received < MIN_VOICE_SAMPLES -> CallLevels.TooShort
            !microphone.detected && !playback.detected -> CallLevels.Quiet
            lost || extendedSilence || gap >= 10 -> CallLevels.Partial
            mode == CallChannels.MicReleased && !microphone.detected -> CallLevels.PlaybackOnly
            mode == CallChannels.MicReleased || inputLost && (microphone.detected || microphone.expected == 0L) -> CallLevels.Partial
            microphone.expected * CALL_FRAME < MIN_VOICE_SAMPLES && playback.detected && !microphone.detected ->
                CallLevels.Listening
            microphone.detected && playback.detected && (microphone.dropout || playback.dropout) -> CallLevels.Partial
            microphone.detected && playback.detected -> CallLevels.Both
            microphone.detected -> CallLevels.MicrophoneOnly
            playback.detected -> CallLevels.PlaybackOnly
            else -> CallLevels.Quiet
        }
    }
}
