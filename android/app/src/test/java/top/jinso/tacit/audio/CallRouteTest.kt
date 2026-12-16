package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Test

class CallRouteTest {
    private val uid = 10020
    private val mic = CallSession(uid, 7)
    private val live = CallSignals(true, uid, mic, false, false, playerId = 42)
    private val idle = CallSignals(false, null, null, false, false)
    private val listening = live.copy(microphone = null)

    @Test fun bluetoothAndSpeakerHandoffsRequireTwoMatchingObservationsInTheOriginalCall() {
        for (gap in listOf(live.copy(player = null, playerId = null), live.copy(communication = false), idle)) {
            val route = CallRoute(mic, live.playerId)
            assertEquals(CallFeed.Duplex, route.observe(live, 0))
            assertEquals(CallFeed.Hold, route.observe(gap, 100))
            assertEquals(CallFeed.Hold, route.observe(live, 400))
            assertEquals(CallFeed.Duplex, route.observe(live, 450))
        }
        val route = CallRoute(mic, live.playerId)
        val newMic = live.copy(microphone = CallSession(uid, 12))
        assertEquals(CallFeed.Hold, route.observe(newMic, 100))
        assertEquals(CallFeed.Duplex, route.observe(newMic, 150))
        assertEquals(CallFeed.Hold, route.observe(newMic.copy(playerId = 57), 200))
        assertEquals(CallFeed.Duplex, route.observe(newMic.copy(playerId = 57), 250))
    }

    @Test fun aConfirmedMeetingCanRemainMutedForHoursWithoutReopeningTheMicrophone() {
        for (muted in listOf(listening, live.copy(micSilenced = true))) {
            val route = CallRoute(mic, live.playerId)
            assertEquals(CallFeed.Hold, route.observe(muted, 10))
            assertEquals(CallFeed.Listening, route.observe(muted, 60))
            for (time in 110L..7_200_000L step 50) assertEquals(CallFeed.Listening, route.observe(muted, time))
            assertEquals(CallFeed.Hold, route.observe(live, 7_200_010))
            assertEquals(CallFeed.Duplex, route.observe(live, 7_200_060))
        }
    }

    @Test fun releasingTheInputMustNotStartAFightForTheCallersMicWhenTheCallerBecomesAudible() {
        for (systemSilencedCaller in listOf(true, false)) {
            var now = 0L
            val wire = java.io.ByteArrayOutputStream().apply { beginCall(uid) }
            val stream = CallStream(mic, live.playerId, CallGate(), wire, {
                when (now) {
                    in 0L..799L -> live
                    in 800L..969L -> if (systemSilencedCaller) live.copy(micSilenced = true) else listening
                    in 970L..1_999L -> live
                    else -> idle
                }
            }, { now }, { now += it })
            var nearStarts = 0
            stream.run { remoteOnly, output, active ->
                if (!remoteOnly) nearStarts++
                VoiceFrames(output, now, remoteOnly).use { frames ->
                    while (active()) {
                        if (!systemSilencedCaller && now == 400L) stream.yieldMicrophone()
                        frames.pump(now, !remoteOnly, { fail() }) { local, pcm, offset, size ->
                            // Even an unexpected packet delayed past MIC_RELEASED must not mix local input.
                            val value = if (local) 400 else 700
                            repeat(size) { pcm[offset + it] = (if (it % 2 == 0) value else -value).toShort() }
                            size
                        }
                        now += 20
                    }
                }
            }
            assertEquals(1, nearStarts)
            val changes = mutableListOf<CallChannels>()
            val levels = CallTrialAudio({ true }, {}, channels = changes::add) { samples, _, _ ->
                assertEquals(1100, samples.first().toInt())
                assertTrue(samples.takeLast(SAMPLE_RATE / 2).all { kotlin.math.abs(it.toInt()) == 700 })
                if (!systemSilencedCaller) assertEquals(700, samples[SAMPLE_RATE / 2].toInt())
            }.receive(wire.toByteArray().inputStream())
            assertEquals(listOf(CallChannels.MicReleased), changes)
            assertEquals(CallLevels.Partial, levels)
        }
    }

    @Test fun aDifferentClientAConflictOrANewCallCannotBorrowContinuity() {
        val changedApp = live.copy(player = uid + 1, microphone = CallSession(uid + 1, 7))
        assertEquals(CallFeed.End, CallRoute(mic, live.playerId).observe(changedApp, 10))
        for (next in listOf(live.copy(conflictingVoice = true), live.copy(player = uid + 1),
            live.copy(microphone = CallSession(uid + 1, 7)), listening.copy(playerId = 53),
            live.copy(microphone = CallSession(uid, 11), playerId = 55))) {
            val route = CallRoute(mic, live.playerId)
            assertEquals(CallFeed.Lost, route.observe(next, 10))
            assertEquals(CallFeed.Lost, route.observe(live, 100))
        }
        val route = CallRoute(mic, live.playerId)
        assertEquals(CallFeed.Hold, route.observe(idle, 0))
        assertEquals(CallFeed.End, route.observe(idle, 500))
        assertEquals(CallFeed.End, route.observe(live, 510))
        val late = CallRoute(mic, live.playerId)
        assertEquals(CallFeed.Hold, late.observe(idle, 0))
        assertEquals(CallFeed.Lost, late.observe(live, 850))
        val other = CallRoute(mic, live.playerId)
        assertEquals(CallFeed.Hold, other.observe(idle, 0))
        assertEquals(CallFeed.Lost, other.observe(live.copy(microphone = CallSession(uid, 10)), 200))
    }

    @Test fun aMidCallIdentityLossWarnsEvenWhenTheSavedPartHadTwoClearLanes() {
        var now = 0L
        val wire = java.io.ByteArrayOutputStream().apply { beginCall(uid) }
        val replacement = live.copy(microphone = CallSession(uid, 11), playerId = 55)
        CallStream(mic, live.playerId, CallGate(), wire, { if (now < 1_000) live else replacement },
            { now }, { now += it }).run { _, output, active ->
            VoiceFrames(output, now).use { frames ->
                while (active()) {
                    frames.pump(now, true, { fail() }) { _, pcm, offset, size ->
                        repeat(size) { pcm[offset + it] = if (it % 2 == 0) 720 else -720 }
                        size
                    }
                    now += 20
                }
            }
        }
        assertEquals(1_000L, now)
        val result = CallTrialAudio({ true }, {}) { pcm, _, _ -> assertEquals(SAMPLE_RATE, pcm.size) }
            .receive(wire.toByteArray().inputStream())
        assertEquals(CallLevels.Partial, result)
    }

    @Test fun anActiveCallerWithoutPlaybackCannotKeepALocalRecorderOpen() {
        val route = CallRoute(mic, live.playerId)
        val gap = live.copy(player = null, playerId = null)
        assertEquals(CallFeed.Hold, route.observe(gap, 0))
        assertEquals(CallFeed.Lost, route.observe(gap, 2_000))
        assertEquals(CallFeed.Lost, route.observe(live, 2_100))
    }

    @Test fun aPlayerMayReturnJustBeforeTheOriginalMicAndANewCallAfterARealHangupStartsNormally() {
        val route = CallRoute(mic, live.playerId)
        assertEquals(CallFeed.Hold, route.observe(idle, 100))
        assertEquals(CallFeed.Hold, route.observe(listening, 200))
        assertEquals(CallFeed.Hold, route.observe(live, 300))
        assertEquals(CallFeed.Duplex, route.observe(live, 350))
        val gate = CallGate()
        gate.start(idle, 0)
        gate.start(live, 100)
        val call = checkNotNull(gate.start(live, 200))
        var now = 300L
        CallStream(call, live.playerId, gate, java.io.ByteArrayOutputStream(), { idle }, { now },
            { now += it }).run { _, _, _ -> fail("No player") }
        val next = live.copy(microphone = CallSession(uid, 23), playerId = 60)
        gate.start(idle, now)
        assertNull(gate.start(next, now + 100))
        assertEquals(next.microphone, gate.start(next, now + 200))
    }

    @Test fun timeAloneNeverRecordsRingbackAndConfirmationCannotBeReusedForAnotherPlayer() {
        val gate = CallGate()
        // Opting in during existing playback must not offer that session.
        for (time in 0L..5_000L step 100) {
            assertNull(gate.start(listening, time))
            assertNull(gate.listenOffer)
        }
        gate.start(idle, 6_000)
        for (time in 6_100L..61_000L step 100) assertNull(gate.start(listening, time))
        val offer = checkNotNull(gate.listenOffer)
        assertNull(gate.acceptListening(offer, listening.copy(playerId = 72), 61_020))
        assertNull(gate.listenOffer)
        assertNull(gate.acceptListening(offer, listening, 61_030))
        gate.start(idle, 62_000)
        for (time in 62_100L..68_000L step 100) gate.start(listening, time)
        val current = checkNotNull(gate.listenOffer)
        val session = checkNotNull(gate.acceptListening(current, listening, 68_050))
        assertNull(gate.acceptListening(current, listening, 68_060))
        val route = CallRoute(session, current.playerId)
        assertEquals(CallFeed.Listening, route.observe(listening, 68_100))
        assertEquals(CallFeed.Hold, route.observe(live, 68_200))
        assertEquals(CallFeed.Duplex, route.observe(live, 68_250))
    }

    @Test fun unknownOrConflictingPlaybackHasNoListeningShortcut() {
        for (s in listOf(listening.copy(conflictingVoice = true), listening.copy(playerId = null),
            listening.copy(communication = false), listening.copy(microphone = CallSession(uid + 1, 8)))) {
            val gate = CallGate()
            gate.start(idle, 0)
            for (time in 100L..8_000L step 100) {
                assertNull(gate.start(s, time))
                assertNull(gate.listenOffer)
            }
        }
    }

    @Test fun routeSwitchAndPlaybackRestartShareOneTimelineAndEndOnlyAtHangup() {
        var now = 0L
        val wire = java.io.ByteArrayOutputStream().apply { beginCall(uid) }
        val inputs = mutableListOf<Boolean>()
        val gate = CallGate()
        gate.start(idle, 0)
        gate.start(live, 1)
        val start = checkNotNull(gate.start(live, 101))
        val stream = CallStream(start, live.playerId, gate, wire, {
            when (now) {
                in 0L..999L -> live
                in 1_000L..1_299L -> live.copy(player = null, playerId = null)
                in 1_300L..2_299L -> listening
                in 2_300L..4_299L -> live.copy(microphone = CallSession(uid, 9))
                else -> idle
            }
        }, { now }, { now += it })
        stream.run { listen, output, active ->
            inputs += listen
            VoiceFrames(output, now, listen).use { frames ->
                while (active()) {
                    if (inputs.size == 3 && now >= 3_000) throw PlaybackLost()
                    frames.pump(now, !listen, { fail() }) { local, pcm, offset, size ->
                        repeat(size) { pcm[offset + it] = ((if (local) 300 else 700) * (if (it % 2 == 0) 1 else -1)).toShort() }
                        size
                    }
                    now += 20
                }
            }
        }
        assertEquals(listOf(false, true, false, false), inputs)
        val heard = mutableListOf<Short>()
        val changes = mutableListOf<CallChannels>()
        val levels = CallTrialAudio({ true }, { assertEquals(uid, it) }, channels = { changes.add(it) }) { pcm, _, _ ->
            heard.addAll(pcm.asList())
        }.receive(wire.toByteArray().inputStream())
        assertEquals(listOf(CallChannels.Listening, CallChannels.Duplex), changes)
        assertEquals(CallLevels.Partial, levels)
        assertEquals(1000, heard[0].toInt())
        assertEquals(0, heard[18_000].toInt())
        assertEquals(700, heard[24_000].toInt())
        assertEquals(1000, heard[60_000].toInt())
        assertTrue(heard.size in (SAMPLE_RATE * 4.25).toInt()..(SAMPLE_RATE * 4.33).toInt())
    }

    @Test fun repeatedDeadSinksEndThisCallAndPermissionFailuresNeverRetry() {
        var now = 0L
        var attempts = 0
        val wire = java.io.ByteArrayOutputStream()
        fun capture() = CallStream(mic, live.playerId, CallGate(), wire, { live }, { now }, { now += it })
        capture().run { _, _, _ -> attempts++; throw PlaybackLost() }
        assertEquals(3, attempts)
        assertEquals(CUT, wire.toByteArray().last().toInt())
        assertThrows(SecurityException::class.java) {
            capture().run { _, _, _ -> attempts++; throw SecurityException() }
        }
        assertEquals(4, attempts)
    }
}
