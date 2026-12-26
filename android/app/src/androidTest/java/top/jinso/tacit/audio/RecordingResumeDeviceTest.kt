package top.jinso.tacit.audio

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.i18n.AppLocale

/** 2026-12-11: after an update or a reboot the phone stayed silent until Tacit was opened again. */
class RecordingResumeDeviceTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val app = context.applicationContext as TacitApp
    private val notifications = context.getSystemService(NotificationManager::class.java)

    @Before fun grant() {
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
    }

    @Test fun anUpdateOrRebootRemindsOnlyWhenRecordingWasOn() {
        assumeFalse("Recording is running in this process", AudioRuntime.capturing())
        val wanted = app.prefs.audioCaptureWanted
        val enabled = app.prefs.enabled(AUDIO_SOURCE)
        val receiver = RecordingResumeReceiver()
        try {
            clearRecordingResume(context)
            app.prefs.setEnabled(AUDIO_SOURCE, true)
            app.prefs.audioCaptureWanted = false
            receiver.onReceive(context, Intent(Intent.ACTION_MY_PACKAGE_REPLACED))
            assertFalse("Nothing to resume when recording was off", posted(expect = false))

            app.prefs.audioCaptureWanted = true
            receiver.onReceive(context, Intent(Intent.ACTION_MY_PACKAGE_REPLACED))
            assertTrue("An update while recording was on asks to resume", posted(expect = true))
            clearRecordingResume(context)
            receiver.onReceive(context, Intent(Intent.ACTION_BOOT_COMPLETED))
            assertTrue("A reboot while recording was on asks to resume", posted(expect = true))

            clearRecordingResume(context)
            receiver.onReceive(context, Intent(Intent.ACTION_SCREEN_ON))
            assertFalse("Other broadcasts are ignored", posted(expect = false))
        } finally {
            clearRecordingResume(context)
            app.prefs.audioCaptureWanted = wanted
            app.prefs.setEnabled(AUDIO_SOURCE, enabled)
        }
    }

    @Test fun returningStraightToSettingsRestoresOnlyRequestedRecording() {
        if (Build.HARDWARE != "ranchu" || Build.VERSION.SDK_INT < 34) return
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(context))
        val enabled = app.prefs.enabled(AUDIO_SOURCE)
        val audio = AudioController(app)
        val title = AppLocale.strings(app).text(R.string.trial_title)
        try {
            app.prefs.setEnabled(AUDIO_SOURCE, true)
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.onActivity { it.callTrialOpen = true }
                compose.waitUntil(8_000) { compose.onAllNodesWithText(title).fetchSemanticsNodes().isNotEmpty() }
                compose.waitForIdle()
                assertFalse(AudioRuntime.capturing())
                // Previously selected recording, no live recorder. Stay in Settings while resuming.
                scenario.moveToState(Lifecycle.State.CREATED)
                app.prefs.audioCaptureWanted = true
                assertFalse(AudioRuntime.capturing())
                scenario.moveToState(Lifecycle.State.RESUMED)
                compose.onNodeWithText(title).assertIsDisplayed()
                compose.waitUntil(6_000) { audio.state().recording }
                assertTrue(AudioRuntime.capturing())
                scenario.onActivity { audio.stop() }
                compose.waitUntil(6_000) { !AudioRuntime.capturing() }
                scenario.recreate()
                compose.waitUntil(8_000) { compose.onAllNodesWithText(title).fetchSemanticsNodes().isNotEmpty() }
                compose.waitForIdle()
                assertFalse(AudioRuntime.capturing())
            }
        } finally {
            if (AudioRuntime.capturing() || app.prefs.audioCaptureWanted) audio.stop()
            app.prefs.setEnabled(AUDIO_SOURCE, enabled)
        }
    }

    @Test fun sameActivityResumesAfterClearingButRespectsAnExplicitStop() {
        // This test clears audio. Only ever run against the disposable emulator application ID.
        if (Build.HARDWARE != "ranchu" || !context.packageName.startsWith("top.jinso.tacit.testclear.")) return
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(context))
        val enabled = app.prefs.enabled(AUDIO_SOURCE)
        val audio = AudioController(app)
        try {
            app.prefs.setEnabled(AUDIO_SOURCE, true)
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.onActivity { app.prefs.audioCaptureWanted = true; audio.start(it) }
                compose.waitUntil(8_000) { audio.state().recording }
                val runtime = AudioRuntime.get(app)
                val generation = runtime.generation
                val gate = java.util.concurrent.CountDownLatch(1)
                runtime.submit { gate.await(10, java.util.concurrent.TimeUnit.SECONDS) }
                try {
                    // Leaving the page may abandon the wait while the recording worker is busy.
                    assertTrue(audio.clearAudio().cancel(false))
                } finally { gate.countDown() }
                compose.waitUntil(8_000) { runtime.generation > generation + 1 && audio.state().recording }
                assertFalse(runtime.clearingAudio)
                assertTrue(scenario.state == Lifecycle.State.RESUMED)
                scenario.onActivity { audio.stop() }
                compose.waitUntil(8_000) { !AudioRuntime.capturing() }
                audio.clearAudio().get(10, java.util.concurrent.TimeUnit.SECONDS)
                compose.waitForIdle()
                assertFalse(AudioRuntime.capturing())
                assertFalse(app.prefs.audioCaptureWanted)
            }
        } finally {
            if (AudioRuntime.capturing() || app.prefs.audioCaptureWanted) audio.stop()
            app.prefs.setEnabled(AUDIO_SOURCE, enabled)
        }
    }

    @Test fun theSystemDeliversRebootAndUpdateToTheReceiver() {
        for (action in listOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED)) {
            val receivers = context.packageManager.queryBroadcastReceivers(Intent(action).setPackage(context.packageName), 0)
            assertTrue(action, receivers.any { it.activityInfo.name == RecordingResumeReceiver::class.java.name })
        }
    }

    /** The notification service applies posts asynchronously; wait briefly for the expected state. */
    private fun posted(expect: Boolean): Boolean {
        val deadline = SystemClock.uptimeMillis() + 2_000
        while (true) {
            val now = notifications.activeNotifications.any { it.id == RESUME_NOTIFICATION_ID }
            if (now == expect || SystemClock.uptimeMillis() > deadline) return now
            SystemClock.sleep(50)
        }
    }
}
