package top.jinso.tacit.audio

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.compose.ui.test.*
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.i18n.AppLocale

/** Emulator only. Real Android notifications and a broken local pipe, no ADB pairing or audio input. */
class CallReminderDeviceTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext.applicationContext as TacitApp
    private val notifications = app.getSystemService(NotificationManager::class.java)
    private val strings = AppLocale.strings(app)
    private val window = PhoneTrial.window
    private val owner = Any()

    private fun isolated(test: (CallReminder) -> Unit) {
        if (Build.HARDWARE != "ranchu" || Build.VERSION.SDK_INT < 34) return
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted)
        val prefs = app.getSharedPreferences("local_call_trial", Context.MODE_PRIVATE)
        check(!PhoneTrial.paired(app) && !prefs.contains("reminder"))
        if (app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        try {
            prefs.edit().putBoolean("paired", true).commit()
            test(checkNotNull(CallTrial.reminder))
        } finally {
            CallTrial.stopAll()
            notifications.cancel(CALL_REMINDER_ID)
            prefs.edit().remove("paired").remove("reminder").commit()
        }
    }

    private fun claim(): TrialWindow.Attempt {
        val attempt = checkNotNull(window.begin(owner) {})
        check(window.arm(attempt) && window.claim(owner) === attempt)
        return attempt
    }

    private fun alert() = notifications.activeNotifications.singleOrNull { it.id == CALL_REMINDER_ID }

    private fun waitForAlert(posted: Boolean) {
        val until = SystemClock.elapsedRealtime() + 3000
        while ((alert() != null) != posted && SystemClock.elapsedRealtime() < until) SystemClock.sleep(30)
        assertEquals(posted, alert() != null)
    }

    @Test fun brokenPipeWarnsOnceAndBothNotificationAndHomeOpenTheSameSwitch() = isolated { reminder ->
        val attempt = claim()
        val (here, there) = ParcelFileDescriptor.createSocketPair()
        val receiver = FutureTask {
            try {
                CallTrial.receive(here, window, attempt, { true }, { true }, {},
                    begin = { error("Unexpected call") }, save = { _, _, _, _ -> error("Unexpected audio") },
                    finish = { error("Unexpected call") })
            } catch (_: java.io.EOFException) {
                // Abrupt loss of the worker, without a stop request.
            }
        }
        thread { receiver.run() }
        TrialPipe(there).use { peer ->
            assertTrue(awaitTrialConsent(peer))
            assertFalse(reminder.needed.value)
            assertNull(alert())
        }
        receiver.get(3, TimeUnit.SECONDS)
        assertEquals(TrialStage.Interrupted, window.state.value)
        assertTrue(reminder.needed.value)
        waitForAlert(true)
        val notification = checkNotNull(alert()).notification
        val channel = notifications.getNotificationChannel(notification.channelId)
        assertTrue(channel.shouldVibrate())
        assertNull(channel.sound)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertTrue(notification.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
        val warning = strings.text(R.string.trial_interruption)
        assertEquals(warning, notification.extras.getString(Notification.EXTRA_TITLE))
        assertEquals(strings.text(R.string.trial_reminder_body), notification.extras.getString(Notification.EXTRA_TEXT))
        val daily = Notification.Builder(app, "tacit.audio")
        val stop = PendingIntent.getBroadcast(app, 43, Intent(app, StopCallRecording::class.java),
            PendingIntent.FLAG_IMMUTABLE)
        assertFalse(CallTrial.addControls(app, daily, stop))
        val ongoing = daily.build()
        assertEquals(warning, ongoing.extras.getString(Notification.EXTRA_TEXT))
        assertEquals(notification.contentIntent, ongoing.contentIntent)
        stop.cancel()

        ActivityScenario.launch(MainActivity::class.java).use {
            fun waitForText(text: String) {
                compose.waitUntil(8000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
            }
            val title = strings.text(R.string.trial_title)
            fun toggle() = compose.onNode(isToggleable() and hasText(title))
            waitForText(warning)
            notification.contentIntent.send()
            waitForText(title)
            toggle().assertIsOff().assertIsDisplayed()
            it.onActivity { activity -> activity.onBackPressedDispatcher.onBackPressed() }
            waitForText(warning)
            assertTrue(reminder.needed.value)
            compose.onNodeWithText(warning).performScrollTo().performClick()
            waitForText(title)
            toggle().assertIsOff()
            assertNull(window.claim(owner))
            assertFalse(AudioRuntime.capturing())
            compose.onNodeWithText(strings.text(R.string.trial_dismiss_reminder),
                substring = true, useUnmergedTree = true).performFirstLinkClick {
                    (it.item as? LinkAnnotation.Clickable)?.tag == "dismiss"
                }
            compose.onNodeWithText(strings.text(R.string.trial_dismiss_reminder), substring = true).assertDoesNotExist()
            toggle().assertIsOff()
            assertFalse(reminder.needed.value)
            assertEquals(TrialStage.Idle, window.state.value)
            waitForAlert(false)
        }
    }

    @Test fun aFreshProcessCanWarnButCannotRecordAndRetryMustSucceedToClearIt() = isolated { reminder ->
        assertTrue(window.ready(claim()))
        // Only the marker survives. Recreate the reader just as Application.onCreate does.
        val restarted = CallReminder(app)
        assertTrue(restarted.needed.value)
        restarted.remindIfAllowed()
        waitForAlert(true)
        val freshWindow = TrialWindow(onSession = restarted::session)
        assertNull(freshWindow.claim(owner))
        notifications.cancel(CALL_REMINDER_ID)
        waitForAlert(false)
        CallReminder(app).remindIfAllowed()
        val failed = checkNotNull(freshWindow.begin(owner) {})
        freshWindow.finish(failed, TrialStage.ConnectionFailed)
        assertTrue(restarted.needed.value)
        SystemClock.sleep(200)
        assertNull(alert())
        val next = checkNotNull(freshWindow.begin(owner) {})
        check(freshWindow.arm(next) && freshWindow.claim(owner) === next)
        assertTrue(freshWindow.ready(next))
        assertFalse(restarted.needed.value)
        freshWindow.disconnected(owner)
        waitForAlert(true)
        val restored = checkNotNull(freshWindow.begin(owner) {})
        check(freshWindow.arm(restored) && freshWindow.claim(owner) === restored)
        assertTrue(freshWindow.ready(restored))
        waitForAlert(false)
        freshWindow.cancel()
        assertFalse(CallReminder(app).needed.value)
        CallTrial.stopAll()
        window.disconnected(owner)
        assertFalse(reminder.needed.value)
        assertFalse(CallReminder(app).needed.value)
        assertNull(alert())
    }
}
