package top.jinso.tacit.audio

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Test

class CallRecoveryTest {
    private val voice = CallApp("test.voice", 10001, "Voice", 1)
    private val meeting = CallApp("test.meeting", 10002, "Meet", 2)
    private val selection = CallChoice.from(listOf(voice, meeting))

    @Test fun anUpdateKeepsExistingInstallationsWithoutTrustingNewAppsOrReusedUids() {
        val afterUpdate = CallChoice(selection.installations.toSet())
        val renamed = voice.copy(title = "New title")
        assertEquals(listOf(renamed), afterUpdate.matching(listOf(
            renamed, meeting.copy(installedAt = 3), meeting.copy(uid = 10003),
            meeting.copy(packageName = "test.another"))))
    }

    private inner class Phone(scope: CoroutineScope) {
        val pending = MutableStateFlow<CallChoice?>(null)
        val wifi = MutableStateFlow(false)
        val owner = Any()
        val window = TrialWindow(onSession = { event ->
            pending.value = if (event == TrialEvent.Interrupted) CallChoice(selection.installations) else null
            true
        }) { 0L }
        val status = MutableStateFlow<CallRestore?>(null)
        val launches = Channel<Pair<Any, List<CallApp>>>(Channel.UNLIMITED)
        var duringLookup = {}
        val results = ArrayDeque<TrialStage>()
        val recovery = CallRecovery(scope, window, pending,
            wifiChanges = { wifi.map { Unit } }, wifi = { wifi.value },
            eligible = {
                duringLookup()
                it.matching(listOf(voice, meeting.copy(installedAt = 9)))
            },
            connect = { service, apps ->
                launches.trySend(service to apps)
                val attempt = checkNotNull(window.begin(service, apps = apps) {})
                val result = results.removeFirstOrNull()
                if (result != null) window.finish(attempt, result)
                else {
                    check(window.arm(attempt) && window.claim(service) === attempt)
                    check(window.ready(attempt))
                }
            },
            status = { _, reason -> status.value = reason },
            backoff = listOf(1, 1))

        suspend fun await(reason: CallRestore) { status.first { it == reason } }
        suspend fun live() { window.state.first { it == TrialStage.Waiting } }
        fun noLaunch() { assertTrue(launches.tryReceive().isFailure) }
    }

    private fun onPhone(test: suspend Phone.() -> Unit) = runBlocking {
        withTimeout(3_000) {
            try { Phone(this).test() } finally { coroutineContext.cancelChildren() }
        }
    }

    @Test fun afterUpgradeOrRebootWaitForDailyRecordingThenWifiAndIgnoreNetworkLossWhenLive() = onPhone {
        pending.value = selection
        await(CallRestore.Recorder)
        recovery.onResume()
        noLaunch()
        recovery.recorder(owner)
        await(CallRestore.Wifi)
        noLaunch()
        wifi.value = true
        live()
        assertEquals(owner to listOf(voice), launches.receive())
        wifi.value = false
        recovery.onResume()
        wifi.subscriptionCount.first { it == 0 }
        assertEquals(TrialStage.Waiting, window.state.value)
        noLaunch()
    }

    @Test fun afterABrokenSessionOnlyTheNewRecorderCanClaimTheReplacement() = onPhone {
        pending.value = selection
        wifi.value = true
        recovery.recorder(owner)
        live()
        assertSame(owner, launches.receive().first)
        recovery.recorder(null)
        window.disconnected(owner)
        await(CallRestore.Recorder)
        val replacement = Any()
        recovery.recorder(replacement)
        live()
        assertSame(replacement, launches.receive().first)
        window.disconnected(owner)
        assertEquals(TrialStage.Waiting, window.state.value)
        window.stopRecording()
        recovery.onResume()
        yield()
        noLaunch()
    }

    @Test fun switchingOffOfflineDisarmsNetworkAndResumeCallbacks() = onPhone {
        pending.value = selection
        recovery.recorder(owner)
        await(CallRestore.Wifi)
        pending.value = null
        wifi.value = true
        recovery.onResume()
        wifi.subscriptionCount.first { it == 0 }
        noLaunch()
    }

    @Test fun stopRacingPackageLookupPreventsEvenTheFirstLaunch() = onPhone {
        pending.value = selection
        duringLookup = { pending.value = null }
        wifi.value = true
        recovery.recorder(owner)
        pending.first { it == null }
        wifi.subscriptionCount.first { it == 0 }
        noLaunch()
    }

    @Test fun delayedWirelessServiceGetsBoundedRetriesThenSettingsReturnWakesIt() = onPhone {
        results.addAll(List(3) { TrialStage.PortNeeded })
        pending.value = selection
        wifi.value = true
        recovery.recorder(owner)
        await(CallRestore.Wireless)
        repeat(3) { launches.receive() }
        noLaunch()
        recovery.onResume()
        live()
        assertSame(owner, launches.receive().first)
        noLaunch()
    }

    @Test fun retryAfterConnectionFailureKeepsTheOriginalScope() = onPhone {
        results.addAll(List(3) { TrialStage.ConnectionFailed })
        pending.value = selection
        wifi.value = true
        recovery.recorder(owner)
        await(CallRestore.Connection)
        repeat(3) { assertEquals(owner to listOf(voice), launches.receive()) }
        assertSame(selection, pending.value)
        noLaunch()
        recovery.onResume()
        live()
        assertEquals(owner to listOf(voice), launches.receive())
        noLaunch()
    }

    @Test fun lostPairingWaitsForUserActionWithoutRepeatedBackgroundAttempts() = onPhone {
        results.add(TrialStage.PairFailed)
        pending.value = selection
        wifi.value = true
        recovery.recorder(owner)
        await(CallRestore.Pair)
        launches.receive()
        noLaunch()
        assertNull(window.claim(owner))
        assertEquals(TrialStage.PairFailed, window.state.value)
    }

    @Test fun aRapidlyDyingWorkerDoesNotCreateAnUnlimitedRestartLoop() = onPhone {
        wifi.value = true
        recovery.recorder(owner)
        pending.value = selection
        repeat(3) {
            launches.receive()
            live()
            window.disconnected(owner)
        }
        await(CallRestore.Connection)
        noLaunch()
        recovery.onResume()
        launches.receive()
        live()
        noLaunch()
    }

    @Test fun aTemporaryPackageServiceErrorDoesNotLoseTheNextReconnect() = onPhone {
        duringLookup = { throw SecurityException("temporarily unavailable") }
        wifi.value = true
        recovery.recorder(owner)
        pending.value = selection
        await(CallRestore.Connection)
        noLaunch()
        duringLookup = {}
        recovery.onResume()
        live()
        assertSame(owner, launches.receive().first)
    }

    @Test fun shortOutagesStayQuietAndAStalledRecorderGetsOnePromptEvenAfterAnUpdate() = runBlocking {
        withTimeout(3_000) {
            val state = MutableStateFlow<CallRestore?>(CallRestore.Wifi)
            val scheduled = Channel<Unit>(Channel.UNLIMITED)
            val expire = Channel<Unit>()
            val notifications = Channel<CallRestore?>(Channel.UNLIMITED)
            val checked = Channel<Unit>(Channel.UNLIMITED)
            var dailyVisible = true
            val watcher = launch {
                state.watchCallInterruptions(refresh = {}, dailyPromptVisible = {
                    checked.trySend(Unit)
                    dailyVisible
                }, alert = { notifications.trySend(state.value) },
                    grace = { scheduled.send(Unit); expire.receive() })
            }
            scheduled.receive()
            state.value = CallRestore.Recorder // Wi-Fi returned during the grace period.
            scheduled.receive()
            expire.send(Unit)
            checked.receive()
            assertTrue(notifications.tryReceive().isFailure)
            dailyVisible = false
            state.value = CallRestore.Wifi
            scheduled.receive()
            state.value = CallRestore.Recorder
            scheduled.receive()
            expire.send(Unit)
            assertEquals(CallRestore.Recorder, notifications.receive())
            assertTrue(notifications.tryReceive().isFailure)
            state.value = CallRestore.Microphone
            assertEquals(CallRestore.Microphone, notifications.receive())
            watcher.cancelAndJoin()
        }
    }
}
