package top.jinso.tacit.audio

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Before
import org.junit.Test
import top.jinso.tacit.TacitApp

/** 2026-12-11: after an update or a reboot the phone stayed silent until Tacit was opened again. */
class RecordingResumeDeviceTest {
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
