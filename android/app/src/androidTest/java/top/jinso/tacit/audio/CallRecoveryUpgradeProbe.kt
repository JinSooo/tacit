package top.jinso.tacit.audio

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import java.security.KeyStore
import java.security.MessageDigest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.i18n.AppLocale

/**
 * Select the three methods by name, in order, with verify-device.py on an empty Android 14+
 * emulator. Each install -r stops the previous process. A disposable Android Keystore
 * identity exercises the production key path, without authorizing a real pairing or any app.
 */
class CallRecoveryUpgradeProbe {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext.applicationContext as TacitApp
    private val prefs = app.getSharedPreferences("local_call_trial", Context.MODE_PRIVATE)
    private val source = CallApp("test.conference", 10091, "Conference", 37)
    private val alerts get() = checkNotNull(CallTrial.reminder)
    private val alias = "tacit.test.call.upgrade"

    private fun fingerprint(identity: TrialIdentity) = MessageDigest.getInstance("SHA-256")
        .digest(identity.certificate.encoded).joinToString("") { "%02x".format(it) }

    private fun checkIdentity() {
        val recovered = checkNotNull(TrialIdentity.load(alias))
        check(fingerprint(recovered) == prefs.getString("probeIdentity", null))
        recovered.tlsSignature() // The private key is still usable, not just the public certificate.
    }

    private fun selected(method: String): Boolean {
        if (InstrumentationRegistry.getArguments().getString("class") != "${javaClass.name}#$method") return false
        check(Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT >= 34 && !AudioRuntime.capturing())
        check(CallApps.installed(app).isEmpty() && TrialIdentity.load() == null)
        return true
    }

    @Test fun startWithAnAcknowledgedChoice() {
        if (!selected("startWithAnAcknowledgedChoice")) return
        check(!app.prefs.audioCaptureWanted && !app.prefs.enabled(AUDIO_SOURCE))
        check(!PhoneTrial.paired(app) && !alerts.needed.value && alerts.waiting.value == null)
        for (permission in listOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS)) {
            if (app.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
                instrumentation.uiAutomation.grantRuntimePermission(app.packageName, permission)
            }
        }
        check(TrialIdentity.load(alias) == null && !prefs.contains("probeIdentity"))
        val identity = TrialIdentity.forPairing(alias)
        check(prefs.edit().putString("probeIdentity", fingerprint(identity)).putBoolean("paired", true).commit())
        val owner = Any()
        val window = PhoneTrial.window
        val attempt = checkNotNull(window.begin(owner, apps = listOf(source)) {})
        assertNull(CallReminder(app).waiting.value)
        check(window.arm(attempt) && window.claim(owner) === attempt && window.ready(attempt))
        assertFalse(alerts.needed.value)
        assertEquals(listOf(source), CallReminder(app).waiting.value?.matching(listOf(source)))
        app.prefs.setEnabled(AUDIO_SOURCE, true)
        app.prefs.audioCaptureWanted = true
        // Leave it active, as it would be immediately before a package replacement.
    }

    @Test fun openingAfterReplacementRestoresTheRecorderAndChecksTheOriginalApps() {
        if (!selected("openingAfterReplacementRestoresTheRecorderAndChecksTheOriginalApps")) return
        checkIdentity()
        check(PhoneTrial.paired(app) && app.prefs.audioCaptureWanted)
        val offline = !localWifiConnected(app)
        val manager = app.getSystemService(NotificationManager::class.java)
        try {
            assertEquals(listOf(source), alerts.waiting.value?.matching(listOf(source, source.copy(uid = 10100))))
            assertEquals(CallRestore.Recorder, alerts.recovery.value)
            assertFalse(manager.activeNotifications.any { it.id == CALL_REMINDER_ID })
            ActivityScenario.launch(MainActivity::class.java).use {
                // No tap on either switch. The foreground service must be live before discovery.
                if (offline) {
                    runBlocking { withTimeout(15_000) { alerts.recovery.first { it == CallRestore.Wifi } } }
                    assertFalse(manager.activeNotifications.any { it.id == CALL_REMINDER_ID })
                    awaitMessage(manager, R.string.trial_restore_wifi, 40_000)
                    Log.i("TacitReconnectProbe", "Waiting for Wi-Fi on the disposable emulator")
                }
                runBlocking { withTimeout(if (offline) 60_000L else 15_000L) {
                    alerts.recovery.first { it == CallRestore.Apps }
                } }
                assertTrue(AudioRuntime.capturing())
                assertEquals(TrialStage.AppsNeeded, PhoneTrial.window.state.value)
                awaitMessage(manager, R.string.trial_restore_apps, 3_000)
                CallTrial.cancel()
                CallTrial.onResume()
                assertTrue(AudioRuntime.capturing())
                assertNull(CallReminder(app).waiting.value)
                assertFalse(alerts.needed.value)
            }
        } finally {
            AudioController(app).stop()
            app.prefs.setEnabled(AUDIO_SOURCE, false)
        }
    }

    private fun awaitMessage(manager: NotificationManager, message: Int, timeout: Long) {
        val until = SystemClock.elapsedRealtime() + timeout
        val expected = AppLocale.strings(app).text(message)
        fun current() = manager.activeNotifications.singleOrNull { it.id == CALL_REMINDER_ID }
            ?.notification?.extras?.getCharSequence(android.app.Notification.EXTRA_TEXT)?.toString()
        while (current() != expected && SystemClock.elapsedRealtime() < until) SystemClock.sleep(60)
        assertEquals(expected, current())
    }

    @Test fun aSecondReplacementDoesNotUndoTheExplicitStop() {
        if (!selected("aSecondReplacementDoesNotUndoTheExplicitStop")) return
        checkIdentity()
        assertTrue(PhoneTrial.paired(app))
        assertNull(alerts.waiting.value)
        assertFalse(alerts.needed.value)
        assertNull(alerts.recovery.value)
        assertEquals(TrialStage.Idle, PhoneTrial.window.state.value)
        assertFalse(app.prefs.audioCaptureWanted)
        KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(alias) }
        check(prefs.edit().remove("probeIdentity").remove("paired").commit())
        check(TrialIdentity.load(alias) == null)
    }
}
