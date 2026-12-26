package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.nio.ByteBuffer
import java.nio.ByteOrder

class CallTrialAudioTest {
    private val uid = 10011
    private val idle = CallSignals(false, null, null, false, false)
    private val ringing = idle.copy(communication = true, player = uid)
    private val live = ringing.copy(microphone = CallSession(uid, 8))

    @Test fun aShortHandoverOrConflictDuringTapCleanupCannotBeLost() {
        val call = live.copy(player = uid + 1, microphone = CallSession(uid + 1, 11))
        val incoming = call.copy(microphone = null)
        for (conflict in listOf(false, true)) {
            val gate = CallGate()
            gate.start(idle, 0)
            gate.start(live, 100)
            val current = checkNotNull(gate.start(live, 200))
            assertTrue(gate.continues(current, live, 10_000))
            assertFalse(gate.continues(current, incoming.copy(conflictingVoice = conflict), 10_050))
            // A conflict visible only at termination must exclude even an
            // apparently clean player-to-mic transition straight afterwards.
            if (conflict) assertNull(gate.start(incoming, 10_100))
            assertNull(gate.start(call, 10_200))
            assertEquals(if (conflict) null else call.microphone, gate.start(call, 10_300))
        }
    }

    @Test fun theNextClientCanRingAndOpenItsOwnMicEvenIfAndroidNeverReportedIdle() {
        val second = uid + 1
        val call = live.copy(player = second, microphone = CallSession(second, 17))
        fun transition(): CallGate {
            val gate = CallGate()
            gate.start(idle, 0)
            gate.start(live, 100)
            assertEquals(live.microphone, gate.start(live, 200))
            // The first player and mode left before its input. The next
            // communication mode came back before the input disappeared.
            assertNull(gate.start(live.copy(communication = false, player = null), 9_000, second))
            return gate
        }
        val gate = transition()
        assertNull(gate.start(call.copy(microphone = null), 9_200, second))
        assertEquals(second, gate.yieldTo)
        assertNull(gate.start(call, 9_500, second))
        assertEquals(call.microphone, gate.start(call, 9_600, second))

        // Focus without a clean player-before-mic transition isn't enough.
        val unproven = transition()
        repeat(4) { assertNull(unproven.start(call, 9_200L + it * 100, second)) }
        // Losing an existing meeting's mic during an input switch must not
        // turn an unproven handover into a new ringing caller.
        unproven.start(call.copy(microphone = null), 9_600)
        repeat(3) { assertNull(unproven.start(call, 9_700L + it * 100)) }
        // An overlap, return to the previous app or a third caller can't
        // inherit the next client's observed transition.
        for (interloper in listOf(call.copy(conflictingVoice = true), live,
            live.copy(player = uid + 2, microphone = CallSession(uid + 2, 14)))) {
            val blocked = transition()
            blocked.start(call.copy(microphone = null), 9_200)
            repeat(3) { assertNull(blocked.start(interloper, 9_300L + it * 100)) }
            repeat(3) { assertNull(blocked.start(call, 9_600L + it * 100)) }
        }
        val overlapping = transition()
        overlapping.start(live.copy(conflictingVoice = true), 9_200)
        overlapping.start(call.copy(microphone = null), 9_300)
        repeat(3) { assertNull(overlapping.start(call, 9_400L + it * 100)) }
    }

    @Test fun aNewCallerCanAnswerDuringTheQuietPeriodButTheOldCallerCannotReopen() {
        val gate = CallGate()
        gate.start(idle, 0)
        gate.start(live, 100)
        assertEquals(live.microphone, gate.start(live, 200))
        val next = uid + 1
        assertNull(gate.start(idle, 32_000, next))
        assertEquals(next, gate.yieldTo)
        val incoming = live.copy(player = next, microphone = CallSession(next, 10))
        assertNull(gate.start(incoming, 32_100, next))
        assertEquals(incoming.microphone, gate.start(incoming, 32_200, next))
        // A stale request for the answered call must not reserve another minute.
        gate.start(idle, 37_100, next)
        gate.start(idle, 37_700, next)
        assertNull(gate.yieldTo)
    }

    @Test fun aStaleSystemModeAfterHangupCannotBlockTheNextCallOrReserveTheDailyMic() {
        val gate = CallGate()
        val modeOnly = idle.copy(communication = true)
        gate.start(idle, 0)
        gate.start(live, 100)
        assertEquals(live.microphone, gate.start(live, 200))
        for (time in 10_000L..11_600L step 100) assertNull(gate.start(modeOnly, time))
        assertNull(gate.yieldTo)

        val next = uid + 1
        val second = live.copy(player = next, microphone = CallSession(next, 9))
        assertNull(gate.start(modeOnly, 11_700, next))
        assertEquals(next, gate.yieldTo)
        assertNull(gate.start(second.copy(microphone = null), 12_000))
        assertNull(gate.start(second, 12_200))
        assertEquals(second.microphone, gate.start(second, 12_300))
    }

    @Test fun aRouteSwitchCannotReopenDailyWhileTheCallersOwnInputIsStillActive() {
        for (lost in listOf(live.copy(communication = false), live.copy(communication = false, player = null))) {
            val gate = CallGate()
            gate.start(idle, 0)
            gate.start(live, 100)
            assertEquals(live.microphone, gate.start(live, 200))
            for (time in 1_000L..2_500L step 100) {
                assertNull(gate.start(lost, time))
                assertEquals(uid, gate.yieldTo)
            }
            // An ordinary recording from another session of the same app
            // without a voice player must not prolong the handoff.
            val note = idle.copy(microphone = CallSession(uid, 9))
            assertNull(gate.start(note, 2_600))
            assertNull(gate.start(note, 3_100))
            assertNull(gate.yieldTo)
        }
    }

    @Test fun overlappingCallersEndCaptureWithoutGivingTheDailyRecorderTheMic() {
        val gate = CallGate()
        gate.start(idle, 0)
        gate.start(live, 100)
        val current = checkNotNull(gate.start(live, 200))
        val other = uid + 1
        val takeover = CallObservation(setOf(uid, other)).apply {
            recording(uid, 8, false, true)
            voicePlayer(uid)
            voicePlayer(other)
        }.signals(communication = true, phone = false)
        assertFalse(takeover.matches(current))
        for (time in 2_000L..3_000L step 100) {
            assertNull(gate.start(takeover, time))
            assertEquals(uid, gate.yieldTo)
        }
        // The other app winning focus isn't consent to join a call in progress.
        val second = live.copy(player = other, microphone = CallSession(other, 9))
        for (time in 3_100L..4_500L step 100) {
            assertNull(gate.start(second, time))
            assertNotNull(gate.yieldTo)
        }
        assertNull(gate.start(idle, 4_600))
        assertNotNull(gate.yieldTo)
        assertNull(gate.start(idle, 5_200))
        assertNull(gate.yieldTo)
        gate.start(second, 5_400)
        assertEquals(second.microphone, gate.start(second, 5_500))
    }

    @Test fun aLongCallCannotReopenDailyOrRearmDuringAShortDeviceSwitch() {
        val gate = CallGate()
        gate.start(idle, 0)
        gate.start(live, 100)
        assertEquals(live.microphone, gate.start(live, 200))
        // The monitor was recording and hasn't polled the gate for 24 s.
        // The OS withdraws all three signals briefly while changing devices.
        assertNull(gate.start(idle, 24_000))
        assertEquals(uid, gate.yieldTo)
        assertNull(gate.start(idle, 24_200))
        val replacement = live.copy(microphone = CallSession(uid, 22))
        repeat(10) {
            assertNull(gate.start(replacement, 24_300L + it * 100))
            assertEquals(uid, gate.yieldTo)
        }
        gate.start(idle, 25_300)
        gate.start(idle, 25_900)
        assertNull(gate.yieldTo)
        gate.start(replacement, 26_000)
        assertEquals(replacement.microphone, gate.start(replacement, 26_100))
    }

    @Test fun anIncomingDingTalkRequestKeepsTheMicFreeBetweenWeChatHangupAndAnswer() {
        val ding = uid + 1
        val gate = CallGate()
        gate.start(idle, 0)
        gate.start(live, 100)
        assertEquals(live.microphone, gate.start(live, 200))
        // The next app has already requested voice focus. The previous app can
        // leave a player behind briefly even after leaving communication mode.
        assertNull(gate.start(live.copy(communication = false), 45_000, ding))
        assertEquals(ding, gate.yieldTo)
        assertNull(gate.start(live.copy(communication = false, player = null), 45_200, ding))
        assertEquals(ding, gate.yieldTo)
        for (time in 45_300L..47_000L step 100) {
            assertNull(gate.start(idle, time, ding))
            assertEquals(ding, gate.yieldTo)
        }
        assertNull(gate.start(ringing.copy(player = ding), 47_100))
        assertEquals(ding, gate.yieldTo)
        val answered = live.copy(player = ding, microphone = CallSession(ding, 12))
        assertNull(gate.start(answered, 47_200))
        assertEquals(answered.microphone, gate.start(answered, 47_300))
        assertNull(gate.start(idle, 70_000))
        assertEquals(ding, gate.yieldTo)
        assertNull(gate.start(idle, 70_500))
        assertNull(gate.yieldTo)
    }

    @Test fun focusAloneCanNeitherStartACallNorKeepTheInputPermanently() {
        val gate = CallGate()
        assertNull(gate.start(idle, 0, uid))
        assertEquals(uid, gate.yieldTo)
        assertNull(gate.start(live.copy(player = null), 5_000, uid))
        assertNull(gate.start(live.copy(player = null), 5_100, uid))
        assertNull(gate.start(idle, 6_000))
        assertNull(gate.yieldTo)
        for (time in 7_000L..68_000L step 100) assertNull(gate.start(idle, time, uid))
        assertNull(gate.yieldTo)
        assertNull(gate.start(idle.copy(conflictingVoice = true), 69_000, uid + 1))
        assertNull(gate.yieldTo)
    }

    @Test fun dingTalkRingbackReleasesTheDailyInputBeforeAnswerAndBridgesThePlayerSwitch() {
        val gate = CallGate()
        gate.start(idle, 0)
        repeat(80) {
            assertNull(gate.start(ringing, 100L + it * 100))
            assertEquals(uid, gate.yieldTo)
        }
        // A different player takes over about 100 ms later. Neither the gap nor
        // a silenced first microphone observation may reopen the daily input.
        assertNull(gate.start(idle, 8_100))
        assertEquals(uid, gate.yieldTo)
        assertNull(gate.start(live.copy(micSilenced = true), 8_200))
        assertEquals(uid, gate.yieldTo)
        assertNull(gate.start(live, 8_300))
        assertEquals(live.microphone, gate.start(live, 8_400))
        assertEquals(uid, gate.yieldTo)
        // A route switch may retire this session. Do not seize the input while
        // the same call continues, or silently start recording another session.
        assertNull(gate.start(live.copy(player = null), 12_000))
        assertEquals(uid, gate.yieldTo)
        assertNull(gate.start(live.copy(microphone = CallSession(uid, 11)), 12_100))
        assertNull(gate.start(idle, 18_000))
        assertNull(gate.start(idle, 18_500))
        assertNull(gate.yieldTo)
    }

    @Test fun aMissedCallReleasesTheReservationAndNonCallsNeverTakeIt() {
        val gate = CallGate()
        // Even a valid call already in progress at opt-in is out of scope.
        gate.start(live, 0)
        assertNull(gate.yieldTo)
        for (skip in listOf(ringing.copy(communication = false), live.copy(player = null),
            ringing.copy(conflictingVoice = true), live.copy(conflictingVoice = true))) {
            gate.start(idle, 100)
            assertNull(gate.start(skip, 200))
            assertNull(gate.yieldTo)
        }
        gate.start(idle, 300)
        gate.start(ringing, 400)
        gate.start(idle, 500)
        assertEquals(uid, gate.yieldTo)
        gate.start(idle, 900)
        assertNull(gate.yieldTo)
        gate.start(ringing, 1_000)
        // Do not suspend the daily mic indefinitely if the caller leaves its mode set.
        gate.start(ringing.copy(player = null), 1_500)
        assertNull(gate.yieldTo)
        gate.start(ringing, 1_600)
        gate.start(ringing.copy(conflictingVoice = true), 1_700)
        assertNull(gate.yieldTo)
    }

    @Test fun ringbackCannotSendAnySamplesOrRegisterAConversation() {
        val prepared = mutableListOf<Int?>()
        val input = ByteArrayOutputStream().apply {
            prepareCall(uid)
            write(WAITING)
            prepareCall(uid)
            write(packet(111, 222))
        }
        assertThrows(IllegalStateException::class.java) {
            CallTrialAudio({ true }, { fail("No answer") }, waiting = { prepared += it }) { _, _, _ ->
                fail("Ringback saved")
            }.receive(input.toByteArray().inputStream())
        }
        assertEquals(listOf(uid, null, uid), prepared)
    }

    @Test fun voiceAndMicrophoneMustMatchOneAllowedAppAndItsCurrentAudioSession() {
        val other = uid + 1
        val foreign = uid + 2
        fun observe(mic: Int, speaker: Int, extra: CallObservation.() -> Unit = {}) =
            CallObservation(setOf(uid, other)).apply {
                recording(mic, 8, false, true)
                voicePlayer(speaker)
                extra()
            }.signals(communication = true, phone = false)
        val first = observe(uid, uid) { recording(foreign, 14, false, false) }
        val next = observe(other, other)
        val gate = CallGate()
        gate.start(idle)
        assertNull(gate.start(first))
        // Reusing the same Android audio session number does not allow a different app to take over.
        assertNull(gate.start(next))
        val session = checkNotNull(gate.start(next))
        assertEquals(CallSession(other, 8), session)
        assertFalse(first.matches(session))
        assertFalse(next.copy(microphone = CallSession(other, 9)).matches(session))
        val unsafe = listOf(observe(uid, other), observe(foreign, foreign), observe(uid, foreign),
            observe(uid, uid) { voicePlayer(other) },
            observe(uid, uid) { recording(other, 8, false, false) },
            observe(uid, uid) { recording(foreign, 9, false, true) },
            observe(uid, uid) { recording(uid, 9, false, true) },
            CallObservation(setOf(uid)).apply {
                recording(uid, 8, false, true); voicePlayer(uid)
            }.signals(communication = true, phone = true))
        gate.start(idle, 0)
        gate.start(idle, 500)
        for (bad in unsafe) {
            assertFalse(bad.connected)
            gate.start(idle)
            assertNull(gate.start(bad))
            repeat(3) { assertNull(gate.start(first)) }
        }
        gate.start(idle)
        assertNull(gate.start(first))
        assertEquals(CallSession(uid, 8), gate.start(first))
    }

    @Test fun incomingAndOutgoingCallsNeedStableAppAudioAndMustRearmFromIdle() {
        val gate = CallGate()
        // Enabling mid-call must never pick up the existing conversation.
        repeat(3) { assertNull(gate.start(live)) }
        assertNull(gate.start(idle))
        assertNull(gate.start(live.copy(player = null)))
        assertNull(gate.start(live))
        val session = checkNotNull(gate.start(live))
        assertTrue(live.matches(session))
        assertFalse(idle.matches(session))
        assertFalse(live.copy(microphone = CallSession(uid, 9)).matches(session))
        assertFalse(live.copy(micSilenced = true).matches(session))
        assertFalse(live.copy(conflictingVoice = true).matches(session))
        repeat(3) { assertNull(gate.start(live.copy(microphone = CallSession(uid, 9)))) }
        assertNull(gate.start(idle, 0))
        assertNull(gate.start(idle, 500))
        assertNull(gate.start(ringing))
        assertNull(gate.start(live.copy(microphone = CallSession(uid, 10))))
        assertEquals(CallSession(uid, 10), gate.start(live.copy(microphone = CallSession(uid, 10))))
    }

    @Test fun missedCallsVoiceMessagesAndShortOrConflictingSignalsDoNotDisableTheNextCall() {
        val gate = CallGate()
        assertNull(gate.start(idle))
        repeat(20) { assertNull(gate.start(ringing)) }
        assertNull(gate.start(idle))
        repeat(3) { assertNull(gate.start(live.copy(communication = false))) }
        assertNull(gate.start(live))
        assertNull(gate.start(live.copy(micSilenced = true)))
        assertNull(gate.start(live.copy(microphone = CallSession(uid, 16))))
        assertNull(gate.start(live))
        assertNull(gate.start(live.copy(conflictingVoice = true)))
        repeat(3) { assertNull(gate.start(live)) }
        assertNull(gate.start(idle))
        assertNull(gate.start(live))
        assertEquals(CallSession(uid, 8), gate.start(live))
    }

    private fun packet(near: Int, far: Int) = ByteBuffer.allocate(1 + CALL_BYTES).order(ByteOrder.LITTLE_ENDIAN).apply {
        put(SAMPLES.toByte())
        for (level in listOf(near, far)) repeat(CALL_FRAME) { putShort(level.toShort()) }
    }.array()

    @Test fun aPartialReadAndATemporaryDeviceGapPreserveTheHealthyChannelWithoutReplayingAudio() {
        val wire = ByteArrayOutputStream()
        VoiceFrames(wire, 0).use { frames ->
            fun step(time: Long, local: Int, remote: Int, chunk: Int = CALL_FRAME) =
                frames.pump(time, true, { fail("Not a permanent failure") }) { mic, data, begin, size ->
                    val value = if (mic) local else remote
                    if (value == 0) 0 else minOf(size, chunk).also { data.fill(value.toShort(), begin, begin + it) }
                }
            assertFalse(step(0, 123, 456, CALL_FRAME / 2))
            assertTrue(step(10, 123, 456))
            assertFalse(step(20, 0, 654))
            assertFalse(step(25, 0, 654))
            assertTrue(step(40, 0, 654))
            assertFalse(step(60, 321, 0))
            assertTrue(step(80, 321, 0))
            assertTrue(step(100, 111, 222))
        }
        assertArrayEquals(packet(123, 456) + packet(0, 654) + packet(321, 0) + packet(111, 222), wire.toByteArray())
    }

    @Test fun aFailedOrStalledMicrophoneIsReleasedOnceAndCannotBreakTheRestOfTheCall() {
        for (failure in listOf(-6, 0, null)) {
            val wire = ByteArrayOutputStream().apply { beginCall(uid) }
            var open = true
            VoiceFrames(wire, 0).use { frames ->
                for (time in 0L..3_000L step 5) {
                    frames.pump(time, open, { assertTrue(open); open = false }) { local, samples, offset, count ->
                        if (local) {
                            assertTrue(open)
                            failure ?: throw IllegalStateException("Retired input")
                        } else if (time % 20 == 0L) {
                            repeat(count) { samples[offset + it] = (if (it % 2 == 0) 700 else -700).toShort() }
                            count
                        } else 0
                    }
                }
            }
            assertFalse(open)
            wire.write(END)
            val saved = mutableListOf<ShortArray>()
            val levels = CallTrialAudio({ true }, {}) { audio, _, _ -> saved += audio.copyOf() }
                .receive(wire.toByteArray().inputStream())
            assertEquals(CallLevels.PlaybackOnly, levels)
            assertTrue(saved.single().size >= SAMPLE_RATE * 2)
            assertTrue(saved.single().all { it.toInt() == 700 || it.toInt() == -700 })
        }
    }

    @Test fun anInputCanRecoverFromAShortReadWithoutHidingTheLostPartOfTheCall() {
        val wire = ByteArrayOutputStream().apply { beginCall(uid) }
        VoiceFrames(wire, 0).use { frames ->
            for (time in 0L..2_000L step 20) {
                frames.pump(time, true, { fail("No permanent error") }) { local, pcm, offset, size ->
                    if (local && time in 300L..1099L) return@pump 0
                    repeat(size) { pcm[offset + it] = if (it % 2 == 0) 530 else -530 }
                    size
                }
            }
        }
        wire.write(END)
        val result = CallTrialAudio({ true }, {}) { samples, _, _ ->
            assertTrue(samples.any { it.toInt() == 530 })
            assertEquals(1060, samples[samples.lastIndex - 1].toInt())
        }.receive(wire.toByteArray().inputStream())
        assertEquals(CallLevels.Partial, result)
    }

    @Test fun aDeadPlaybackTapCannotLeaveOnlyAnUnboundedLocalRecorder() {
        for (failure in listOf(-6, 0)) {
            val wire = ByteArrayOutputStream()
            VoiceFrames(wire, 0).use { frames ->
                assertThrows(IllegalStateException::class.java) {
                    for (time in 0L..1_600L step 20) {
                        frames.pump(time, true, { fail("Expected session shutdown") }) { local, _, _, n ->
                            if (local) n else failure
                        }
                    }
                }
                assertTrue(frames.sent <= 75)
            }
        }
    }

    @Test fun aRevokedGrantStopsCaptureWithoutFallingBackToPlayback() {
        val wire = ByteArrayOutputStream()
        VoiceFrames(wire, 0).use { frames ->
            assertThrows(SecurityException::class.java) {
                frames.pump(0, true, { fail("Cannot keep recording") }) { mic, _, _, n ->
                    if (mic) throw SecurityException()
                    n
                }
            }
        }
        assertEquals(0, wire.size())
    }

    private fun tone(near: Int, far: Int) = ByteBuffer.allocate(1 + CALL_BYTES).order(ByteOrder.LITTLE_ENDIAN).apply {
        put(SAMPLES.toByte())
        for (level in listOf(near, far)) repeat(CALL_FRAME) {
            putShort((if (it % 32 < 16) level else -level).toShort())
        }
    }.array()

    @Test fun aSoundAtPickupDoesNotMaskAMissingMicrophoneForTheRestOfAMinute() {
        val local = tone(500, 0)
        val remote = tone(0, 750)
        val stream = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(5) { write(local) }
            repeat(2995) { write(remote) }
            write(END)
        }
        val levels = CallTrialAudio({ true }, {}) { _, _, _ -> }
            .receive(stream.toByteArray().inputStream())
        assertEquals(CallLevels.PlaybackOnly, levels)
    }

    @Test fun resumedAudioKeepsItsTimeAndDoesNotDuplicateThePreSwitchSound() {
        val stream = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(1497) { write(tone(500, 0)) }
            write(HOLD)
            write(GAP)
            java.io.DataOutputStream(this).writeShort(15)
            repeat(50) { write(tone(0, 640)) }
            write(END)
        }
        val data = mutableListOf<Short>()
        val levels = CallTrialAudio({ true }, {}) { samples, start, _ ->
            assertEquals(data.size.toLong(), start)
            data.addAll(samples.asList())
        }.receive(stream.toByteArray().inputStream())
        assertEquals(1562 * CALL_FRAME, data.size)
        assertTrue(data.subList(1497 * CALL_FRAME, 1512 * CALL_FRAME).all { it == 0.toShort() })
        assertEquals(640, data[1512 * CALL_FRAME].toInt())
        assertEquals(CallLevels.Partial, levels)
    }

    @Test fun intentionalListeningNeverMixesLocalSamplesOrReportsAMissingMicrophone() {
        val stream = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(60) { write(tone(2000, 310).apply { this[0] = LISTEN_SAMPLES.toByte() }) }
            write(END)
        }
        val levels = CallTrialAudio({ true }, {}) { samples, _, _ ->
            assertTrue(samples.all { it.toInt() == 310 || it.toInt() == -310 })
        }.receive(stream.toByteArray().inputStream())
        assertEquals(CallLevels.Listening, levels)
    }

    @Test fun aLaterLossOfOneLaneIsNotHiddenByAGoodBeginning() {
        val first = tone(470, 470)
        val next = tone(400, 0)
        val stream = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(500) { write(first) }
            repeat(6_100) { write(next) }
            write(END)
        }
        val levels = CallTrialAudio({ true }, {}) { _, _, _ -> }
            .receive(stream.toByteArray().inputStream())
        assertEquals(CallLevels.Partial, levels)
    }

    @Test fun prolongedSilenceOrHardwareLossAfterGoodFramesNeedsAReplayHint() {
        val both = tone(470, 470)
        val quiet = tone(0, 0)
        for (hardware in listOf(false, true)) {
            val stream = ByteArrayOutputStream().apply {
                beginCall(uid)
                repeat(100) { write(both) }
                if (hardware) write(INPUT_LOST) else repeat(6_001) { write(quiet) }
                write(END)
            }
            assertEquals(CallLevels.Partial, CallTrialAudio({ true }, {}) { _, _, _ -> }
                .receive(stream.toByteArray().inputStream()))
        }
    }

    @Test fun holdAndDisconnectCannotCreateAPhantomRecordingOrUnboundedGap() {
        for (gap in listOf(0, 251, 65535)) {
            val stream = ByteArrayOutputStream().apply {
                beginCall(uid)
                write(HOLD)
                write(GAP)
                java.io.DataOutputStream(this).writeShort(gap)
                write(END)
            }
            assertThrows(IllegalStateException::class.java) {
                CallTrialAudio({ true }, {}) { _, _, _ -> fail() }.receive(stream.toByteArray().inputStream())
            }
        }
        val stream = ByteArrayOutputStream().apply { beginCall(uid); write(HOLD); write(CUT) }
        assertEquals(CallLevels.TooShort, CallTrialAudio({ true }, {}) { _, _, _ -> fail() }
            .receive(stream.toByteArray().inputStream()))
    }

    @Test fun fourSecondsOfPacketsDoNotProveBothSidesWerePresent() {
        fun result(first: ByteArray, second: ByteArray): Pair<CallLevels, List<Short>> {
            val stream = ByteArrayOutputStream().apply {
                beginCall(uid)
                repeat(100) { write(first) }
                repeat(100) { write(second) }
                write(END)
            }
            val saved = mutableListOf<Short>()
            val levels = CallTrialAudio({ true }, {}) { data, _, _ -> saved += data.toList() }
                .receive(stream.toByteArray().inputStream())
            assertEquals(4 * SAMPLE_RATE, saved.size)
            return levels to saved
        }
        val normal = result(tone(220, 0), tone(0, 470))
        val bleed = result(tone(220, 0), tone(470, 0))
        assertEquals(normal.second, bleed.second)
        assertEquals(CallLevels.Both, normal.first)
        assertEquals(CallLevels.MicrophoneOnly, bleed.first)
        assertEquals(CallLevels.PlaybackOnly, result(tone(0, 0), tone(0, 470)).first)
        assertEquals(CallLevels.Quiet, result(tone(0, 0), tone(0, 0)).first)
    }

    @Test fun aHangupBeforeTheFirstUsableClipDoesNotOfferAnUnavailableReplay() {
        val wire = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(MIN_VOICE_SAMPLES / CALL_FRAME - 1) { write(tone(240, 360)) }
            write(END)
        }
        val levels = CallTrialAudio({ true }, {}) { _, _, _ -> fail("Incomplete clip") }
            .receive(wire.toByteArray().inputStream())
        assertEquals(CallLevels.TooShort, levels)
    }

    @Test fun aClickOrConstantOffsetIsNotSpeechAndSignalsMayArriveInDifferentClips() {
        val stream = ByteArrayOutputStream().apply {
            beginCall(uid)
            write(tone(32767, 32767))
            repeat(1499) { write(packet(200, -400)) }
            repeat(12) { write(tone(0, 175)) }
            write(END)
        }
        val levels = CallTrialAudio({ true }, {}) { _, _, _ -> }.receive(stream.toByteArray().inputStream())
        assertEquals(CallLevels.PlaybackOnly, levels)
    }

    @Test fun standbyDoesNotAllocateAThirtySecondCallBuffer() {
        // Host-only probe. Android's compile classpath intentionally omits JMX.
        val api = runCatching { Class.forName("com.sun.management.ThreadMXBean") }.getOrNull()
        org.junit.Assume.assumeNotNull(api)
        val meter = Class.forName("java.lang.management.ManagementFactory").getMethod("getThreadMXBean").invoke(null)
        org.junit.Assume.assumeTrue(checkNotNull(api).isInstance(meter) &&
            api.getMethod("isThreadAllocatedMemoryEnabled").invoke(meter) == true)
        val bytes = api.getMethod("getThreadAllocatedBytes", Long::class.javaPrimitiveType)
        val receiver = CallTrialAudio({ true }, { fail() }) { _, _, _ -> fail() }
        val id = Thread.currentThread().id
        fun allocation(): Long {
            val wire = ByteArray(16) { WAITING.toByte() }.inputStream()
            val before = bytes.invoke(meter, id) as Long
            assertThrows(EOFException::class.java) { receiver.receive(wire) }
            return (bytes.invoke(meter, id) as Long) - before
        }
        val least = List(4) { allocation() }.min()
        assertTrue("Standby allocated $least bytes", least < SAMPLE_RATE * AUDIO_CLIP_SECONDS * Short.SIZE_BYTES)
    }

    @Test fun separatesRingingAndPreservesBothVoicesAndTailAcrossThirtySeconds() {
        val wire = ByteArrayOutputStream()
        repeat(7) { wire.write(WAITING) }
        wire.beginCall(uid)
        val local = packet(-201, 0)
        val remote = packet(0, 505)
        repeat(750) { wire.write(local) }
        repeat(750) { wire.write(remote) }
        wire.write(packet(25000, 25000))
        wire.write(packet(-25000, -25000))
        wire.write(END)
        var starts = 0
        val clips = mutableListOf<Triple<Long, Boolean, ShortArray>>()
        CallTrialAudio({ true }, { starts++ }) { samples, first, tail ->
            clips.add(Triple(first, tail, samples.copyOf()))
        }.receive(wire.toByteArray().inputStream())
        assertEquals(1, starts)
        assertEquals(2, clips.size)
        val (from, final, pcm) = clips.first()
        assertEquals(0L, from)
        assertFalse(final)
        assertEquals(SAMPLE_RATE * 30, pcm.size)
        assertEquals(-201, pcm[0].toInt())
        assertEquals(505, pcm.last().toInt())
        val tail = clips.last()
        assertTrue(tail.second)
        assertEquals(pcm.size.toLong(), tail.first)
        assertEquals(2 * CALL_FRAME, tail.third.size)
        assertEquals(Short.MAX_VALUE, tail.third.first())
        assertEquals(Short.MIN_VALUE, tail.third.last())
    }

    @Test fun revocationDiscardsUncommittedSamplesAndNeverAcceptsUnannouncedAudio() {
        val data = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(40) { write(packet(1, 2)) }
            write(END)
        }.toByteArray()
        val stream = data.inputStream()
        CallTrialAudio({ stream.available() > 2 }, {}) { _, _, _ -> fail("revoked") }.receive(stream)
        assertThrows(IllegalStateException::class.java) {
            CallTrialAudio({ true }, {}) { _, _, _ -> fail() }.receive(packet(1, 2).inputStream())
        }
    }

    @Test fun aFullSaveQueueKeepsThePreviousCallBlockAndRejectsTheNextPayload() {
        val first = packet(12, 23)
        val next = packet(97, 1)
        val wire = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(30 * SAMPLE_RATE / CALL_FRAME) { write(first) }
            write(next)
            write(END)
        }.toByteArray().inputStream()
        val writes = PendingAudioWrites(maxClips = 1)
        val worker = ArrayDeque<Runnable>()
        val session = CaptureSession()
        var reservation: PendingAudioWrites.Reservation? = null
        var saved = 0
        assertThrows(RecordingStorageFull::class.java) {
            CallTrialAudio({ true }, {}, beforeBlock = {
                reservation = writes.reserve() ?: throw RecordingStorageFull()
            }) { samples, offset, final ->
                assertEquals(0L, offset)
                assertFalse(final)
                writes.enqueuePcm({ worker.addLast(it) }, "call", 0, samples,
                    session, { session }, {}, checkNotNull(reservation)) { pcm ->
                    assertTrue(pcm.all { it == 35.toShort() })
                    saved += pcm.size
                }
            }.receive(wire)
        }
        assertEquals("PCM has not been read from the next packet", CALL_BYTES + 1, wire.available())
        assertEquals(1, worker.size)
        worker.removeFirst().run()
        assertEquals(30 * SAMPLE_RATE, saved)
        assertTrue(writes.hasCapacity)
    }

    @Test fun tappingStopKeepsCompletedFramesAndExcludesTheNextFrame() {
        val wire = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(30) { write(packet(20, 10)) }
            write(packet(0, 80))
        }.toByteArray().inputStream()
        val clips = mutableListOf<ShortArray>()
        // Stop when the next header has arrived, before its PCM payload.
        CallTrialAudio({ wire.available() > CALL_BYTES }, {}, keepTail = { true }) { samples, _, final ->
            assertTrue(final)
            clips.add(samples.copyOf())
        }.receive(wire)
        assertEquals(30 * CALL_FRAME, clips.single().size)
        assertTrue(clips.single().all { it.toInt() == 30 })
    }

    @Test fun disconnectedSocketCannotInventSamplesFromAnIncompletePacket() {
        val wire = ByteArrayOutputStream().apply {
            beginCall(uid)
            repeat(30) { write(packet(0, 4)) }
            write(packet(101, 5), 0, 144)
        }
        val saved = mutableListOf<ShortArray>()
        assertThrows(EOFException::class.java) {
            CallTrialAudio({ true }, {}) { data, _, _ -> saved.add(data.copyOf()) }.receive(wire.toByteArray().inputStream())
        }
        assertEquals(30 * CALL_FRAME, saved.single().size)
        assertTrue(saved.single().all { it.toInt() == 4 })
    }
}
