package top.jinso.tacit.audio

/** The player ID is short-lived. Never store it or use a package name as evidence of a call. */
internal data class ListenOffer(val uid: Int, val playerId: Int)

internal enum class CallFeed { Duplex, Listening, Hold, End, Lost }

/**
 * Lives strictly inside one acknowledged BEGIN/END. A route can replace either end of a call.
 * Keep one original audio identity across the change. During a complete gap require the very
 * same input to return, and never carry an acknowledgement across another app or a phone call.
 */
internal class CallRoute(private val session: CallSession, firstPlayer: Int?) {
    private var mic = session.micSession
    private var player = firstPlayer
    private var feed = if (mic == null) CallFeed.Listening else CallFeed.Duplex
    private var paused: Long? = null
    var idleSince: Long? = null
        private set
    private var candidate: CallSignals? = null
    private var candidateSince = 0L

    fun observe(signal: CallSignals, now: Long): CallFeed {
        if (feed == CallFeed.End || feed == CallFeed.Lost) return feed
        // A disappearing client can be a normal hangup. Losing its identities while it
        // still owns voice audio is an interrupted recording, even if both lanes were fine.
        val stillActive = signal.communication &&
            (signal.player == session.uid || signal.microphone?.uid == session.uid)
        if (signal.conflictingVoice || signal.player?.let { it != session.uid } == true ||
            signal.microphone?.uid?.let { it != session.uid } == true) return end(lost = stillActive)
        val empty = signal.player == null && signal.microphone == null
        if (empty && idleSince == null) idleSince = now
        if (idleSince?.let { now - it >= 500 } == true ||
            paused?.let { now - it >= 2_000 } == true) return end(lost = stillActive)

        if (!signal.communication || signal.player == null) return hold(now, null)
        val input = signal.microphone?.micSession?.takeUnless { signal.micSilenced }
        val sameMic = mic != null && mic == input
        val samePlayer = player == signal.playerId
        if (idleSince != null && input == null && samePlayer && mic != null) return hold(now, null)
        if (!sameMic && (idleSince != null || player == null || !samePlayer)) return end(lost = true)
        val next = if (input == null) CallFeed.Listening else CallFeed.Duplex
        if (feed == next && mic == input && samePlayer) return feed
        if (signal != candidate || now - candidateSince < 50) return hold(now, signal)
        paused = null
        idleSince = null
        candidate = null
        mic = input
        player = signal.playerId
        feed = next
        return feed
    }

    private fun hold(now: Long, next: CallSignals?): CallFeed {
        if (paused == null) paused = now
        if (next != candidate) {
            candidate = next
            candidateSince = now
        }
        feed = CallFeed.Hold
        return feed
    }

    private fun end(lost: Boolean = false): CallFeed {
        feed = if (lost) CallFeed.Lost else CallFeed.End
        return feed
    }
}
