package top.jinso.tacit.audio

import io.github.muntashirakon.adb.trialService
import java.net.InetAddress
import org.junit.Assert.*
import org.junit.Test

class PhoneTrialTest {
    @Test fun clearingHistoryOnlyInterruptsLiveConnectionsAndNeverGrantsOrRevokesConsent() {
        val events = mutableListOf<TrialEvent>()
        val trial = TrialWindow(onSession = { events.add(it) }) { 0L }
        val pairing = checkNotNull(trial.begin(null) {})
        trial.stopRecording(interrupted = true)
        assertTrue(trial.active(pairing))
        trial.finish(pairing, TrialStage.Paired)
        for (phase in listOf(TrialStage.Connecting, TrialStage.Waiting, TrialStage.Recording)) {
            events.clear()
            val owner = Any()
            val attempt = checkNotNull(trial.begin(owner) {})
            check(trial.arm(attempt) && trial.claim(owner) === attempt)
            if (phase != TrialStage.Connecting) check(trial.ready(attempt))
            if (phase == TrialStage.Recording) check(trial.startCall(attempt))
            trial.stopRecording(interrupted = true)
            assertFalse(trial.ready(attempt))
            trial.disconnected(owner)
            trial.stopRecording(interrupted = true)
            if (phase == TrialStage.Connecting) {
                assertTrue(events.isEmpty())
                assertEquals(TrialStage.Idle, trial.state.value)
            } else {
                assertEquals(listOf(TrialEvent.Ready, TrialEvent.Interrupted), events)
                assertEquals(TrialStage.Interrupted, trial.state.value)
            }
        }
    }

    @Test fun reviewingAPairingResultNeitherReopensItNorDismissesANewerAttemptOrInterruption() {
        val window = TrialWindow { 5L }
        window.report(TrialStage.Paired)
        window.dismissPairingResult(TrialStage.Paired)
        assertEquals(TrialStage.Idle, window.state.value)
        val next = checkNotNull(window.begin(Any()) {})
        window.dismissPairingResult(TrialStage.Paired)
        assertTrue(window.active(next))
        assertEquals(TrialStage.Connecting, window.state.value)
        window.cancel()
        window.report(TrialStage.Interrupted)
        window.dismissPairingResult(TrialStage.PairFailed)
        window.dismissPairingResult(TrialStage.Interrupted)
        assertEquals(TrialStage.Interrupted, window.state.value)
    }

    private val recorder = Any()
    private var time = 0L
    private val window = TrialWindow { time }

    @Test fun consentFreezesUniqueAppsAndCannotBeExpandedByEditingThePicker() {
        val call = CallApp("test.call", 10001, "Call", 1)
        val meeting = CallApp("test.meet", 10002, "Meet", 2)
        val choices = mutableListOf(call, meeting)
        assertThrows(IllegalArgumentException::class.java) {
            window.begin(recorder, apps = listOf(call, meeting.copy(uid = call.uid))) {}
        }
        assertThrows(IllegalArgumentException::class.java) {
            window.begin(recorder, apps = listOf(call, meeting.copy(packageName = call.packageName))) {}
        }
        val pending = checkNotNull(window.begin(recorder, apps = choices) {})
        choices.clear()
        choices.add(call.copy(packageName = "test.unrelated", uid = 10003))
        assertTrue(window.arm(pending))
        assertSame(pending, window.claim(recorder))
        assertTrue(window.ready(pending))
        assertEquals(listOf(call, meeting), window.selectedApps())
        window.cancel()
        assertTrue(window.selectedApps().isEmpty())
    }

    @Test fun pairingAndAStaleOrAbsentConfirmationCannotStartATrial() {
        val pair = window.begin(null) {}!!
        assertFalse(window.arm(pair))
        assertNull(window.claim(recorder))
        window.finish(pair, TrialStage.Paired)
        assertNull(window.claim(recorder))
        val pending = window.begin(recorder) {}!!
        assertNull(window.claim(recorder))
        assertTrue(window.arm(pending))
        assertNull(window.claim(Any()))
        time = 60_000L // Background timeout task has not run on a suspended phone.
        assertNull(window.claim(recorder))
    }

    private fun enable(owner: Any = recorder): TrialWindow.Attempt {
        val pending = window.begin(owner) {}!!
        assertFalse(window.startCall(pending))
        assertTrue(window.arm(pending))
        assertSame(pending, window.claim(owner))
        assertFalse(window.startCall(pending))
        assertTrue(window.ready(pending))
        return pending
    }

    @Test fun failedOptInClosesTheConnectionBeforeAnyCallCanStart() {
        var closed = 0
        val trial = TrialWindow(onSession = { it != TrialEvent.Ready }) { time }
        val attempt = checkNotNull(trial.begin(recorder) { closed++ })
        assertTrue(trial.arm(attempt))
        assertSame(attempt, trial.claim(recorder))
        assertFalse(trial.ready(attempt))
        assertFalse(trial.startCall(attempt))
        trial.disconnected(recorder)
        assertEquals(1, closed)
        assertEquals(TrialStage.StartNotSaved, trial.state.value)
        assertTrue(trial.selectedApps().isEmpty())
    }

    @Test fun onlyAnAcknowledgedSessionCanLeaveAnInterruptionReminder() {
        val events = mutableListOf<TrialEvent>()
        val trial = TrialWindow(onSession = { events.add(it) }) { time }
        fun connect(): TrialWindow.Attempt {
            val attempt = checkNotNull(trial.begin(recorder) {})
            assertTrue(trial.arm(attempt))
            assertSame(attempt, trial.claim(recorder))
            return attempt
        }
        val pairing = checkNotNull(trial.begin(null) {})
        trial.stopRecording()
        assertTrue(trial.active(pairing))
        trial.finish(pairing, TrialStage.Paired)
        connect()
        trial.disconnected(recorder)
        assertEquals(TrialStage.ConnectionFailed, trial.state.value)
        assertTrue(events.isEmpty())

        val first = connect()
        assertTrue(trial.ready(first))
        assertTrue(trial.startCall(first))
        assertTrue(trial.endCall(first, CallLevels.Both))
        assertEquals(listOf(TrialEvent.Ready), events)
        trial.disconnected(Any())
        assertTrue(trial.startCall(first))
        trial.disconnected(recorder)
        assertFalse(trial.finish(first, TrialStage.Interrupted))
        assertEquals(listOf(TrialEvent.Ready, TrialEvent.Interrupted), events)

        val second = connect()
        assertTrue(trial.ready(second))
        assertFalse(trial.finish(first, TrialStage.Interrupted))
        trial.stopRecording()
        trial.disconnected(recorder)
        assertEquals(listOf(TrialEvent.Ready, TrialEvent.Interrupted, TrialEvent.Ready, TrialEvent.Stopped), events)
        assertEquals(TrialStage.Idle, trial.state.value)
    }

    @Test fun aSingleOptInAcceptsMultipleCallsOnOneConnectionEvenAfterTwoDays() {
        val pending = enable()
        assertNull(window.claim(recorder))
        assertFalse(window.arm(pending))
        window.finish(pending, TrialStage.ConnectionFailed, onlyBeforeClaim = true)
        time += 61 * 60_000L
        assertTrue(window.startCall(pending))
        assertEquals(TrialStage.Recording, window.state.value)
        assertFalse(window.startCall(pending))
        assertFalse(window.ready(pending))
        time += 70 * 60_000L
        assertTrue(window.endCall(pending, CallLevels.MicrophoneOnly))
        assertEquals(TrialStage.Waiting, window.state.value)
        assertEquals(CallLevels.MicrophoneOnly, window.lastCall.value)
        time += 48 * 60 * 60_000L
        assertTrue(window.startCall(pending))
        assertTrue(window.endCall(pending, CallLevels.Both))
        assertEquals(CallLevels.Both, window.lastCall.value)
        assertEquals(TrialStage.Waiting, window.state.value)
        assertNull(window.begin(recorder) {})
    }

    @Test fun pauseOrStopRevokesTheSessionAndNoLaterRecorderCanReuseIt() {
        for (inCall in listOf(false, true)) {
            val pending = enable()
            if (inCall) assertTrue(window.startCall(pending))
            window.cancel(Any())
            assertTrue(window.active(pending))
            if (inCall) window.cancel() else window.cancel(recorder)
            assertFalse(window.active(pending))
            assertFalse(window.startCall(pending))
            assertFalse(window.endCall(pending, CallLevels.Both))
            assertNull(window.claim(Any()))
            assertNull(window.claim(recorder))
            assertNull(window.lastCall.value)
        }
    }

    @Test fun anOldConnectionCannotStartOrStopANewSessionOrLeaveStaleResults() {
        var closed = 0
        val old = window.begin(recorder) { closed++ }!!
        window.arm(old)
        window.claim(recorder)
        window.ready(old)
        window.startCall(old)
        window.endCall(old, CallLevels.Quiet)
        window.cancel()
        val next = enable(Any())
        assertFalse(window.startCall(old))
        assertFalse(window.endCall(old, CallLevels.Both))
        window.finish(old, TrialStage.Interrupted)
        assertEquals(1, closed)
        assertEquals(TrialStage.Waiting, window.state.value)
        assertNull(window.lastCall.value)
        assertTrue(window.startCall(next))
    }

    @Test fun aClaimWithoutALiveWorkerDoesNotCreateIndefiniteConsent() {
        val pending = window.begin(recorder) {}!!
        assertTrue(window.arm(pending))
        assertSame(pending, window.claim(recorder))
        time = 60_000L
        assertFalse(window.ready(pending))
        assertFalse(window.startCall(pending))
    }

    @Test fun switchingToSplitScreenRetiresOnlyTheUnansweredNotice() {
        val window = TrialWindow { 10L }
        var dismissed = 0
        val notice = checkNotNull(window.begin(null, replyId = "pending") { dismissed++ })
        window.switchToManualPairing()
        assertEquals(TrialStage.ManualPair, window.state.value)
        assertEquals(1, dismissed)
        assertFalse(window.takeReply("pending", TrialStage.Pairing))
        val manual = checkNotNull(window.begin(null) {})
        assertFalse(window.finish(notice, TrialStage.PairFailed))
        window.switchToManualPairing()
        assertTrue(window.active(manual))
        window.finish(manual, TrialStage.Paired)
        val owner = Any()
        val recording = checkNotNull(window.begin(owner) {})
        window.switchToManualPairing()
        assertTrue(window.active(recording))
        assertEquals(TrialStage.Connecting, window.state.value)
    }

    @Test fun switchingAfterDiscoveryFailedKeepsThePortPromptAndRetiresTheNotice() {
        var dismissed = false
        checkNotNull(window.begin(null, replyId = "port", withPort = true) { dismissed = true })
        window.switchToManualPairing()
        assertEquals(TrialStage.PairPortNeeded, window.state.value)
        assertTrue(dismissed)
        assertFalse(window.takeReply("port", TrialStage.Pairing))
    }

    @Test fun notificationReplyMustBelongToTheCurrentUnlockedPairingFlowAndCannotArmACall() {
        var dismissed = 0
        val pending = window.begin(null, replyId = "first") { dismissed++ }!!
        assertFalse(window.arm(pending))
        assertFalse(window.takeReply("old", TrialStage.Pairing))
        time += CODE_TIMEOUT
        assertFalse(window.takeReply("first", TrialStage.Pairing))
        assertEquals(TrialStage.PairFailed, window.state.value)
        window.begin(null, replyId = "second") { dismissed++ }
        window.cancel()
        window.begin(null, replyId = "third") { dismissed++ }
        assertFalse(window.takeReply("second", TrialStage.Pairing))
        assertTrue(window.takeReply("third", TrialStage.Pairing))
        assertFalse(window.takeReply("third", TrialStage.Pairing))
        assertNull(window.claim(recorder))
        assertEquals(3, dismissed)
        assertEquals("001234", pairingCode(" 001234 "))
        assertEquals(32109 to "001234", pairingPortAndCode(" 32109  001234 "))
        for (invalid in listOf("32109001234", "32109", "001234", "080 001234", "65536 123456",
            "12345:001234", "12345 001234 5", "10.0.0.9:32109 123456", "32109 00A234"))
            assertNull(pairingPortAndCode(invalid))
        for (invalid in listOf(null, "1234", "1234567", "123 456", "12345a", "０１２３４５")) {
            assertNull(pairingCode(invalid))
        }
    }

    @Test fun serviceRejectsOtherAppsAndShellMetacharactersAndDiscoveryIgnoresRemoteAddresses() {
        val path = "/data/app/~~Example_1==/top.jinso.tacit-GiU5y-==/base.apk"
        assertTrue(trialService(path).contains("CallTrialShell --call-session "))
        for (bad in listOf(path + "\n", path.replace("Example", "Ex'ample"), path + " ; echo",
            path.replace("tacit", "other"), path.replace("~~Example_1==", ".."))) {
            assertThrows(IllegalArgumentException::class.java) { trialService(bad) }
        }
        for (address in listOf("0.0.0.0", "127.0.0.1", "224.0.0.1", "192.0.2.123", "::1")) {
            assertFalse(deviceAddress(InetAddress.getByName(address)))
        }
    }
}
