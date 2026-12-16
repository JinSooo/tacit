package top.jinso.tacit.audio

import java.io.DataOutputStream
import java.io.OutputStream

/** A playback sink can die during an output device change. Permission errors are never retried. */
internal class PlaybackLost : IllegalStateException("Voice playback stopped")

/** One clock and one acknowledgement per call, even if Android replaces a recording device.
 * Each open invocation owns and releases both of its inputs before returning. */
internal class CallStream(
    private val session: CallSession,
    firstPlayer: Int?,
    private val gate: CallGate,
    private val output: OutputStream,
    private val observe: () -> CallSignals,
    private val clock: () -> Long,
    private val wait: (Long) -> Unit = { Thread.sleep(it) },
) {
    private val route = CallRoute(session, firstPlayer)
    private var feed = CallFeed.Hold
    private var retryAt = 0L
    private var failures = 0
    private var lastFailure: Long? = null
    private var lastFrame: Long? = null
    private var resume = false
    private var cut = false
    private var lastSignal: CallSignals? = null
    private var micBlocked = false

    fun yieldMicrophone() {
        if (micBlocked) return
        micBlocked = true
        output.write(MIC_RELEASED)
    }

    // Write the observed gap only if another complete packet actually follows it.
    private val packets = object : OutputStream() {
        override fun write(b: Int) {
            check(b == INPUT_LOST)
            output.write(b)
        }
        override fun write(bytes: ByteArray, offset: Int, length: Int) {
            val now = clock()
            val previous = lastFrame
            if (resume && previous != null) {
                val missed = (now - previous) / 20 - 1
                if (missed > MAX_GAP_FRAMES) {
                    cut = true
                    throw PlaybackLost()
                }
                if (missed > 0) {
                    output.write(GAP)
                    DataOutputStream(output).writeShort(missed.toInt())
                }
            }
            resume = false
            output.write(bytes, offset, length)
            lastFrame = now
        }
    }

    private fun poll(): CallFeed {
        val signal = observe()
        lastSignal = signal
        // If Android silences the calling app as we record, it may become audible
        // again precisely because we released the input. Never enter a retry loop.
        // A participant turning off the mic normally removes the input altogether.
        if (feed == CallFeed.Duplex && signal.micSilenced && signal.microphone?.uid == session.uid)
            yieldMicrophone()
        feed = route.observe(signal, clock())
        return feed
    }

    fun run(open: (listening: Boolean, packets: OutputStream, active: () -> Boolean) -> Unit) {
        poll()
        while (!cut && feed != CallFeed.End && feed != CallFeed.Lost) {
            if (feed == CallFeed.Hold || clock() < retryAt) {
                // Keep the permission check live without running either input.
                output.write(HOLD)
                wait(50)
                poll()
                continue
            }
            val expected = feed
            try {
                open(expected == CallFeed.Listening || micBlocked, packets) { poll() == expected }
            } catch (_: PlaybackLost) {
                output.write(INPUT_LOST)
                val now = clock()
                if (lastFailure?.let { now - it >= 10_000 } == true) failures = 0
                lastFailure = now
                if (++failures > 2) cut = true
                retryAt = now + 150
                poll()
            }
            resume = true
        }
        val signal = checkNotNull(lastSignal)
        // A clean hangup already spent the quiet interval here. Do not impose it twice.
        gate.continues(session, signal, if (signal.idle) route.idleSince ?: clock() else clock())
        output.write(if (cut || feed == CallFeed.Lost) CUT else END)
    }
}
