package top.jinso.tacit.audio

import android.app.Notification
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import java.net.InetAddress
import java.security.SecureRandom
import org.junit.Assert.*
import org.junit.Test

/** Real system PendingIntents with no pairing endpoint or audio. */
class PairingNoticeDeviceTest {
    @Test fun pairingDiscoveryUsesThePhoneInterfaceAndNotItsConnectionPort() {
        if (Build.HARDWARE != "ranchu" || Build.VERSION.SDK_INT < 34) return
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val network = app.getSystemService(ConnectivityManager::class.java)
        assertFalse(deviceAddress(InetAddress.getLoopbackAddress()))
        val addresses = network.getLinkProperties(network.activeNetwork)?.linkAddresses.orEmpty()
        if (addresses.isNotEmpty()) assertTrue(addresses.any { deviceAddress(it.address) })
        // Select this method explicitly with the system pairing dialog open on
        // the test emulator. Discover only. Do not read a code or open a connection.
        if (InstrumentationRegistry.getArguments().getString("class") ==
            "${javaClass.name}#pairingDiscoveryUsesThePhoneInterfaceAndNotItsConnectionPort") {
            val pairing = checkNotNull(localDebugPort(app, pairing = true)) { "No local pairing port" }
            val launching = checkNotNull(localDebugPort(app)) { "No local connection port" }
            check(pairing != launching) { "Pairing and connection services must stay separate" }
        }
    }

    @Test fun inlineReplyIsPrivateAndCannotBeDeliveredToAnotherRequest() {
        if (Build.HARDWARE != "ranchu" || Build.VERSION.SDK_INT < 34) return
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val receiver = app.packageManager.getReceiverInfo(
            android.content.ComponentName(app, PairingReply::class.java), PackageManager.ComponentInfoFlags.of(0))
        assertFalse(receiver.exported)
        val window = PhoneTrial.window
        val previous = PairingNotice(app)
        val current = PairingNotice(app)
        try {
            val old = previous.build().actions.single().actionIntent
            val request = current.build()
            val action = request.actions.single()
            assertNotNull("Tapping a notice without inline reply must lead back to pairing", request.contentIntent)
            assertTrue(request.contentIntent.isImmutable)
            assertTrue(request.contentIntent.isActivity)
            assertEquals(Notification.Action.SEMANTIC_ACTION_REPLY, action.semanticAction)
            assertEquals(Notification.VISIBILITY_SECRET, request.visibility)
            assertTrue(request.flags and Notification.FLAG_LOCAL_ONLY != 0)
            assertEquals(CODE_TIMEOUT, request.timeoutAfter)
            assertFalse(request.allowSystemGeneratedContextualActions)
            assertTrue(action.isAuthenticationRequired)
            assertFalse(action.allowGeneratedReplies)
            assertEquals(PAIR_REPLY, action.remoteInputs.single().resultKey)
            assertEquals(app.packageName, action.actionIntent.creatorPackage)
            assertNotEquals(old, action.actionIntent)
            checkNotNull(window.begin(null, replyId = current.id, close = current::dismiss))
            previous.dismiss()
            assertThrows(PendingIntent.CanceledException::class.java) { old.send() }
            assertEquals(TrialStage.EnterCode, window.state.value)
            request.deleteIntent.send()
            val deadline = SystemClock.elapsedRealtime() + 3_000L
            while (window.state.value == TrialStage.EnterCode && SystemClock.elapsedRealtime() < deadline) {
                Thread.sleep(20)
            }
            assertEquals(TrialStage.Idle, window.state.value)
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            assertThrows(PendingIntent.CanceledException::class.java) { action.actionIntent.send() }
        } finally {
            window.cancel()
            previous.dismiss()
            current.dismiss()
        }
    }

    @Test fun aSplitScreenRequestCancelsBothSystemActionsAndRejectsLateReplies() {
        if (Build.HARDWARE != "ranchu" || Build.VERSION.SDK_INT < 34) return
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val window = PhoneTrial.window
        val notice = PairingNotice(app)
        try {
            val request = notice.build()
            val review = Intent(REVIEW_PAIRING)
            val pending = checkNotNull(window.begin(null, replyId = notice.id, close = notice::dismiss))
            assertTrue(CallTrial.opensRecovery(review))
            assertEquals(TrialStage.EnterCode, window.state.value)
            window.switchToManualPairing()
            assertThrows(PendingIntent.CanceledException::class.java) { request.actions.single().actionIntent.send() }
            assertThrows(PendingIntent.CanceledException::class.java) { request.deleteIntent.send() }
            assertFalse(window.finish(pending, TrialStage.PairFailed))
            assertEquals(TrialStage.ManualPair, window.state.value)
            window.dismissPairingResult(TrialStage.ManualPair)
            assertFalse(CallTrial.opensRecovery(review))
        } finally {
            window.cancel()
            notice.dismiss()
        }
    }

    @Test fun portFallbackDoesNotReuseOrAcceptACodeOnlyReply() {
        if (Build.HARDWARE != "ranchu" || Build.VERSION.SDK_INT < 34) return
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val window = PhoneTrial.window
        val request = PairingNotice(app, withPort = true)
        try {
            val notification = request.build()
            assertEquals(Notification.VISIBILITY_SECRET, notification.visibility)
            assertTrue(notification.flags and Notification.FLAG_LOCAL_ONLY != 0)
            val reply = notification.actions.single()
            assertTrue(reply.isAuthenticationRequired)
            val paired = PhoneTrial.paired(app)
            checkNotNull(window.begin(null, replyId = request.id, close = request::dismiss))
            val message = Intent()
            RemoteInput.addResultsToIntent(reply.remoteInputs, message, Bundle().apply {
                putCharSequence(PAIR_REPLY, "123456")
            })
            reply.actionIntent.send(app, 0, message)
            val deadline = SystemClock.elapsedRealtime() + 3_000L
            while (window.state.value == TrialStage.EnterCode &&
                SystemClock.elapsedRealtime() < deadline) Thread.sleep(25)
            assertEquals(TrialStage.PairFailed, window.state.value)
            assertEquals(paired, PhoneTrial.paired(app))
            assertThrows(PendingIntent.CanceledException::class.java) { reply.actionIntent.send(app, 0, message) }
        } finally {
            window.cancel()
            request.dismiss()
        }
    }

    @Test fun replyReachesThisRequestButCannotPairIfDiscoveryIsUnavailable() {
        if (Build.HARDWARE != "ranchu" || Build.VERSION.SDK_INT < 34) return
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val window = PhoneTrial.window
        val request = PairingNotice(app)
        // Only submit a well-formed synthetic code to an isolated offline emulator.
        // On other network configurations test malformed input before discovery.
        val network = app.getSystemService(ConnectivityManager::class.java)
        val offline = Build.TYPE == "userdebug" && !PhoneTrial.paired(app) &&
            network.getNetworkCapabilities(network.activeNetwork)
                ?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true &&
            localDebugPort(app, pairing = true) == null
        val digits = if (offline) SecureRandom().nextInt(1_000_000).toString().padStart(6, '0') else "invalid"
        try {
            val reply = request.build().actions.single()
            checkNotNull(window.begin(null, replyId = request.id, close = request::dismiss))
            val message = Intent()
            RemoteInput.addResultsToIntent(reply.remoteInputs, message, Bundle().apply {
                putCharSequence(PAIR_REPLY, digits)
            })
            reply.actionIntent.send(app, 0, message)
            val deadline = SystemClock.elapsedRealtime() + 10_000L
            val expected = if (offline) TrialStage.PairPortNeeded else TrialStage.PairFailed
            while (window.state.value in listOf(TrialStage.EnterCode, TrialStage.Pairing) &&
                SystemClock.elapsedRealtime() < deadline) Thread.sleep(25)
            assertEquals(expected, window.state.value)
            if (offline) assertFalse(PhoneTrial.paired(app))
            assertThrows(PendingIntent.CanceledException::class.java) { reply.actionIntent.send(app, 0, message) }
        } finally {
            window.cancel()
            request.dismiss()
        }
    }
}
