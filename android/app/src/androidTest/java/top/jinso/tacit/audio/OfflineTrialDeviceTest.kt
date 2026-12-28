package top.jinso.tacit.audio

import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import io.github.muntashirakon.adb.LocalTrialLink
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Test

/**
 * Ordinary runs exercise the socket with no system privileges. To test the
 * wireless launcher as well, select an individual method on an isolated, empty
 * userdebug AVD with wireless debugging enabled. Target only this test app.
 * Refuse every attempt to start an audio stream.
 */
class OfflineTrialDeviceTest {
    @Test fun previousPickerPreferencesCannotAddOtherMicrophoneAppsOrAuthorizeRecording() {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val file = "test-call-selection-${UUID.randomUUID()}"
        val isolated = object : ContextWrapper(base) {
            override fun getSharedPreferences(name: String, mode: Int) = base.getSharedPreferences(file, mode)
        }
        try {
            val old = base.packageName
            check(base.getSharedPreferences(file, Context.MODE_PRIVATE).edit()
                .putStringSet("selected_call_apps", setOf(old)).commit())
            assertFalse(PhoneTrial.paired(isolated))
            val apps = CallApps.installed(isolated)
            assertTrue(apps.all { it.packageName in CallApps.supported && it.packageName != old })
            assertFalse(CallApps.stillInstalled(isolated, CallApp(old, Process.myUid(), "Other",
                base.packageManager.getPackageInfo(old, 0).firstInstallTime)))
        } finally {
            base.deleteSharedPreferences(file)
        }
    }

    @Test fun anUnselectedSourceCannotOpenTheMicrophoneOrStartACaptureRun() {
        val window = TrialWindow()
        val owner = Any()
        val selected = CallApp("test.selected", 10010, "Selected", 1L)
        val attempt = checkNotNull(window.begin(owner, apps = listOf(selected)) {})
        check(window.arm(attempt) && window.claim(owner) === attempt)
        val (here, there) = ParcelFileDescriptor.createSocketPair()
        val receiver = FutureTask {
            try {
                CallTrial.receive(here, window, attempt, { true }, { true }, {},
                    begin = { fail("Unexpected capture run") }, save = { _, _, _, _ -> fail("Unexpected samples") },
                    finish = { fail("Unexpected finish") })
                fail("Unselected source was accepted")
            } catch (_: IllegalStateException) {
                // Reject the unknown UID before sending the per-call acknowledgment.
            }
        }
        thread { receiver.run() }
        try {
            TrialPipe(there).use { peer ->
                assertTrue(awaitTrialConsent(peer))
                peer.outputStream.beginCall(selected.uid + 1)
                receiver.get(3, TimeUnit.SECONDS)
                assertEquals(-1, peer.inputStream.read())
                assertEquals(TrialStage.Interrupted, window.state.value)
                assertFalse(CallTrial.receiving)
            }
        } finally {
            window.cancel()
            receiver.cancel(true)
            here.close()
        }
    }

    @Test fun aLostCallPipeWhileRingingReturnsTheDailyMicWithoutStartingAnyCall() {
        val source = CallApp("test.voice", 10_012, "Voice", 2L)
        val window = TrialWindow()
        val owner = Any()
        val attempt = checkNotNull(window.begin(owner, apps = listOf(source)) {})
        check(window.arm(attempt) && window.claim(owner) === attempt)
        val handoff = MicrophoneHandoff()
        assertNull(handoff.beginDaily())
        val (here, there) = ParcelFileDescriptor.createSocketPair()
        val receiver = FutureTask {
            try {
                CallTrial.receive(here, window, attempt, { true }, { true }, {},
                    begin = { fail("Ringing cannot start recording") },
                    save = { _, _, _, _ -> fail("Ringing cannot save samples") },
                    finish = { fail("Ringing cannot finish a call") }, handoff = handoff)
            } catch (_: java.io.EOFException) {
                // The peer ended before it sent a BEGIN.
            }
        }
        thread { receiver.run() }
        try {
            TrialPipe(there).use { peer ->
                assertTrue(awaitTrialConsent(peer))
                peer.outputStream.prepareCall(source.uid)
                val deadline = SystemClock.elapsedRealtime() + 1_000
                while (!handoff.yieldDaily && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(5)
                assertTrue(handoff.endDaily())
                assertNotNull(handoff.beginDaily())
                assertEquals(TrialStage.Waiting, window.state.value)
                assertFalse(CallTrial.receiving)
            }
            receiver.get(3, TimeUnit.SECONDS)
            assertEquals(TrialStage.Interrupted, window.state.value)
            assertNull(handoff.beginDaily())
            assertFalse(handoff.endDaily())
        } finally {
            window.cancel()
            receiver.cancel(true)
            here.close()
        }
    }

    @Test fun launcherClosesAndNotificationStopsOnlyCalls() {
        checkClosedStandby(revoke = false)
        if (selected("launcherClosesAndNotificationStopsOnlyCalls")) checkLaunch(leaveWifi = false)
    }

    @Test fun automaticWaitingContinuesOnCellularWithDisplayOff() {
        checkClosedStandby(revoke = true)
        if (selected("automaticWaitingContinuesOnCellularWithDisplayOff")) checkLaunch(leaveWifi = true)
    }

    @Test fun listeningOfferExpiresWithItsPlayerAndSwipingKeepsTheSameSessionVisible() {
        if (Build.VERSION.SDK_INT < 34 || Build.HARDWARE != "ranchu") return
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val source = CallApp("test.voice", 10030, "Conference", 1L)
        val gate = TrialWindow()
        val owner = Any()
        val attempt = checkNotNull(gate.begin(owner, apps = listOf(source)) {})
        check(gate.arm(attempt) && gate.claim(owner) === attempt)
        val (here, there) = ParcelFileDescriptor.createSocketPair()
        val redrawn = CountDownLatch(1)
        val expected = java.util.concurrent.atomic.AtomicBoolean(false)
        val levels = ArrayBlockingQueue<CallLevels>(1)
        val receiver = FutureTask {
            CallTrial.receive(here, gate, attempt, { true }, { true }, {
                if (expected.get()) redrawn.countDown()
            }, begin = { assertEquals(source, it.app) }, save = { _, data, _, _ ->
                assertTrue(data.all { it.toInt() == 500 || it.toInt() == -500 })
            }, finish = {}, report = { _, result -> levels.add(result) })
        }
        val stopAll = PendingIntent.getBroadcast(app, 101, Intent(app, StopCallRecording::class.java)
            .setAction("test-other-stop"), PendingIntent.FLAG_IMMUTABLE)
        fun notice(): Notification {
            val builder = Notification.Builder(app, "tacit.audio")
            check(CallTrial.addControls(app, builder, stopAll))
            return builder.build()
        }
        thread { receiver.run() }
        try {
            TrialPipe(there).use { peer ->
                assertTrue(awaitTrialConsent(peer))
                val initial = notice()
                expected.set(true)
                initial.deleteIntent.send()
                assertTrue(redrawn.await(2, TimeUnit.SECONDS))
                assertEquals(TrialStage.Waiting, gate.state.value)
                assertEquals(initial.actions.first().actionIntent, notice().actions.first().actionIntent)
                val first = ListenOffer(source.uid, 123)
                val next = first.copy(playerId = 456)
                fun poll(offer: ListenOffer): Int {
                    peer.outputStream.offerListening(offer)
                    return peer.inputStream.read()
                }
                assertEquals(WAITING, poll(first))
                val old = notice().actions.first()
                assertTrue(old.isAuthenticationRequired)
                assertEquals(WAITING, poll(next))
                val fresh = notice().actions.first()
                assertNotEquals(old.actionIntent, fresh.actionIntent)
                old.actionIntent.send()
                InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                assertEquals(WAITING, poll(next))
                assertFalse(CallTrial.receiving)
                fresh.actionIntent.send()
                val deadline = SystemClock.elapsedRealtime() + 2_000
                while (poll(next) != BEGIN) {
                    check(SystemClock.elapsedRealtime() < deadline)
                    SystemClock.sleep(20)
                }
                peer.outputStream.beginCall(source.uid)
                assertEquals(BEGIN, peer.inputStream.read())
                assertEquals(TrialStage.Recording, gate.state.value)
                assertEquals(2, notice().actions.size)
                VoiceFrames(peer.outputStream, 0, listening = true).use { output ->
                    repeat(60) { i ->
                        output.pump(i * 20L, false, { fail() }) { mic, data, start, count ->
                            assertFalse(mic)
                            repeat(count) { data[start + it] = if (it % 2 == 0) 500 else -500 }
                            count
                        }
                    }
                }
                peer.outputStream.write(END)
                assertEquals(CallLevels.Listening, levels.poll(3, TimeUnit.SECONDS))
                assertEquals(WAITING, poll(first))
                gate.cancel(owner)
                peer.outputStream.write(WAITING)
                receiver.get(3, TimeUnit.SECONDS)
                assertEquals(TrialStage.Idle, gate.state.value)
            }
        } finally {
            gate.cancel()
            receiver.cancel(true)
            stopAll.cancel()
            here.close()
        }
    }

    @Test fun withdrawalWhileUpdatingTheNotificationNeverAcknowledgesTheCall() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        for (revoke in listOf(false, true)) {
            val events = mutableListOf<TrialEvent>()
            val window = TrialWindow(onSession = { events.add(it) })
            val owner = Any()
            val source = CallApp("test.call", 10011, "Example", 1L)
            val attempt = checkNotNull(window.begin(owner, apps = listOf(source)) {})
            check(window.arm(attempt) && window.claim(owner) === attempt)
            val (here, there) = ParcelFileDescriptor.createSocketPair()
            var granted = true
            var incoming: String? = null
            val finished = mutableListOf<String>()
            val receiver = FutureTask {
                try {
                    CallTrial.receive(here, window, attempt, { true }, { granted }, changed = {
                        if (CallTrial.receiving) {
                            if (revoke) granted = false else {
                                window.cancel(owner)
                                // The next recorder may build its waiting notice before this
                                // receiver gets to the finally block that releases the old one.
                                val stop = PendingIntent.getBroadcast(app, 105, Intent(app, StopCallRecording::class.java)
                                    .setAction("stop-test-recorder"), PendingIntent.FLAG_IMMUTABLE)
                                try {
                                    val notice = Notification.Builder(app, "tacit.audio").setContentTitle("Waiting")
                                    assertFalse(CallTrial.addControls(app, notice, stop))
                                    assertEquals("Waiting", notice.build().extras.getCharSequence(Notification.EXTRA_TITLE))
                                    assertFalse(CallTrial.receiving)
                                } finally { stop.cancel() }
                            }
                        }
                    }, begin = { incoming = it.id }, save = { _, _, _, _ -> fail("Unacknowledged audio") },
                        finish = { finished.add(it) })
                } catch (_: IllegalStateException) {
                    // The recorder rejects the worker before the worker can open an input.
                }
            }
            thread { receiver.run() }
            try {
                TrialPipe(there).use { peer ->
                    assertTrue(awaitTrialConsent(peer))
                    peer.outputStream.beginCall(source.uid)
                    receiver.get(3, TimeUnit.SECONDS)
                    assertEquals(-1, peer.inputStream.read())
                    assertEquals(listOf(checkNotNull(incoming)), finished)
                    assertEquals(listOf(TrialEvent.Ready, if (revoke) TrialEvent.Interrupted else TrialEvent.Stopped), events)
                    assertFalse(CallTrial.receiving)
                }
            } finally {
                window.cancel()
                receiver.cancel(true)
                here.close()
            }
        }
    }

    private fun selected(method: String) =
        InstrumentationRegistry.getArguments().getString("class") == "${javaClass.name}#$method"

    /** Exercise the actual stop action and a permission revocation while the worker is idle. */
    private fun checkClosedStandby(revoke: Boolean) {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val events = mutableListOf<TrialEvent>()
        val window = TrialWindow(onSession = { events.add(it) })
        val owner = Any()
        val attempt = checkNotNull(window.begin(owner) {})
        check(window.arm(attempt))
        check(window.claim(owner) === attempt)
        val (here, there) = ParcelFileDescriptor.createSocketPair()
        val available = java.util.concurrent.atomic.AtomicBoolean(true)
        val receiver = FutureTask {
            CallTrial.receive(here, window, attempt, { true }, { available.get() }, {},
                begin = { error("Unexpected audio") }, save = { _, _, _, _ -> error("Unexpected samples") },
                finish = { error("Unexpected call") })
        }
        thread { receiver.run() }
        val stopAll = PendingIntent.getBroadcast(app, 99, Intent(app, StopCallRecording::class.java)
            .setAction("test-unused-stop-all"), PendingIntent.FLAG_IMMUTABLE)
        try {
            TrialPipe(there).use { peer ->
                assertTrue(awaitTrialConsent(peer))
                assertEquals(TrialStage.Waiting, window.state.value)
                assertFalse(CallTrial.receiving)
                val builder = Notification.Builder(app, "tacit.audio")
                assertTrue(CallTrial.addControls(app, builder, stopAll))
                val notification = builder.build()
                assertEquals(2, notification.actions.size)
                assertEquals(stopAll, notification.actions[1].actionIntent)
                assertNotEquals(notification.actions[0].actionIntent, notification.deleteIntent)
                // Dismissing the foreground notification on an unlocked phone is not an opt-out.
                checkNotNull(notification.deleteIntent).send()
                InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                assertEquals(TrialStage.Waiting, window.state.value)
                if (revoke) {
                    available.set(false)
                    Thread.sleep(250) // One permission check interval.
                } else {
                    CallTrial.stop("stale")
                    assertEquals(TrialStage.Waiting, window.state.value)
                    notification.actions[0].actionIntent.send()
                    val deadline = SystemClock.elapsedRealtime() + 2_000
                    while (window.state.value != TrialStage.Idle && SystemClock.elapsedRealtime() < deadline) {
                        Thread.sleep(10)
                    }
                    assertEquals(TrialStage.Idle, window.state.value)
                }
                peer.outputStream.write(WAITING)
                receiver.get(3, TimeUnit.SECONDS)
                assertEquals(-1, peer.inputStream.read())
                assertEquals(listOf(TrialEvent.Ready, if (revoke) TrialEvent.Interrupted else TrialEvent.Stopped), events)
                assertFalse(CallTrial.addControls(app, builder, stopAll))
                assertFalse(CallTrial.receiving)
            }
        } finally {
            window.cancel()
            receiver.cancel(true)
            stopAll.cancel()
            here.close()
        }
    }

    private fun checkLaunch(leaveWifi: Boolean) {
        check(Build.HARDWARE == "ranchu" && Build.TYPE == "userdebug" && Build.VERSION.SDK_INT >= 34)
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        check(runCatching { app.packageManager.getPackageUid("com.tencent.mm", 0) }.isFailure)
        val alias = "test.tacit.offline.${UUID.randomUUID()}"
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val window = TrialWindow()
        val owner = Any()
        val pending = checkNotNull(window.begin(owner) {})
        val sockets = ArrayBlockingQueue<ParcelFileDescriptor>(1)
        val waiting = CountDownLatch(1)
        val complete = CountDownLatch(1)
        check(CallTrialProvider.accept == null)
        CallTrialProvider.accept = {
            if (window.claim(owner) === pending && sockets.offer(it)) intArrayOf(Process.myUid()) else null
        }
        val receiver = FutureTask {
            val socket = checkNotNull(sockets.poll(24, TimeUnit.SECONDS)) { "No Binder handoff" }
            CallTrial.receive(socket, window, pending, { true }, { true }, changed = {
                if (window.state.value == TrialStage.Waiting) waiting.countDown()
            }, begin = { error("Audio rejected by test") }, save = { _, _, _, _ -> error("No audio expected") },
                finish = { error("Unexpected call") })
            assertFalse(CallTrial.receiving)
        }
        try {
            val port = checkNotNull(localDebugPort(app)) { "No local wireless debugging service found" }
            val key = TrialIdentity.forPairing(alias)
            thread { try { receiver.run() } finally { complete.countDown() } }
            LocalTrialLink().use { link ->
                link.runTrial(port, key, app.applicationInfo.sourceDir) { window.arm(pending) }
            }
            check(waiting.await(6, TimeUnit.SECONDS)) { "No waiting state after launcher close" }
            Log.i(TAG, "Launch connection closed. Local worker ready.")
            if (leaveWifi) {
                waitForMobileWithDisplayOff(app, complete)
                Log.i(TAG, "Still waiting on cellular after display-off standby. No audio requested.")
            } else {
                check(!complete.await(4, TimeUnit.SECONDS)) { "Worker stopped with the startup connection" }
            }
            assertFalse(complete.await(1, TimeUnit.SECONDS))
            assertEquals(TrialStage.Waiting, window.state.value)
            assertNull(window.lastCall.value)
            window.cancel(owner)
            receiver.get(5, TimeUnit.SECONDS)
            assertEquals(TrialStage.Idle, window.state.value)
            assertFalse(CallTrial.receiving)
        } finally {
            window.cancel()
            CallTrialProvider.accept = null
            receiver.cancel(true)
            sockets.poll()?.close()
            store.deleteEntry(alias)
        }
    }

    private fun waitForMobileWithDisplayOff(app: Context, done: CountDownLatch) {
        val network = app.getSystemService(ConnectivityManager::class.java)
        val power = app.getSystemService(PowerManager::class.java)
        val deadline = SystemClock.elapsedRealtime() + 180_000
        var since = 0L
        while (SystemClock.elapsedRealtime() < deadline) {
            val now = SystemClock.elapsedRealtime()
            val mobile = network.getNetworkCapabilities(network.activeNetwork)
                ?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
            if (!mobile || power.isInteractive) since = 0
            else if (since == 0L) {
                since = now
                Log.i(TAG, "Cellular, display off. Measuring standby.")
            } else if (now - since >= 65_000L) return
            check(!done.await(350, TimeUnit.MILLISECONDS)) { "Worker stopped while waiting offline" }
        }
        error("Expected 65 seconds of cellular standby with display off")
    }

    private companion object { const val TAG = "TacitTrialTest" }
}
