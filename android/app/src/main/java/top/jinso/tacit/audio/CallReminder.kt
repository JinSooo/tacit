package top.jinso.tacit.audio

import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLocale

internal const val CALL_REMINDER_ID = 705
private const val CHANNEL = "tacit.audio.call.interrupted"
private const val OPEN = "top.jinso.tacit.REVIEW_CALL_RECORDING"
private const val KEY = "reminder"
private const val OFF = 0
private const val WATCHING = 1
private const val NOTIFIED = 2

/**
 * Persist only the obligation to warn. A fresh process cannot own the previous
 * pipe, so a marker left by that process is always an interruption, never consent.
 */
internal class CallReminder(private val app: Application) {
    private val prefs = app.getSharedPreferences("local_call_trial", Context.MODE_PRIVATE)
    private val manager = app.getSystemService(NotificationManager::class.java)
    private var marker = prefs.getInt(KEY, OFF)
    private val pending = MutableStateFlow(marker != OFF)
    val needed = pending.asStateFlow()

    private fun save(value: Int) {
        if (marker == value) return
        marker = value
        // A process may be reclaimed immediately after readiness or an explicit stop.
        val edit = prefs.edit()
        if (value == OFF) edit.remove(KEY) else edit.putInt(KEY, value)
        if (!edit.commit()) android.util.Log.w("TacitCallTrial", "Could not persist interruption reminder")
    }

    @Synchronized fun session(event: TrialEvent) {
        when (event) {
            TrialEvent.Ready, TrialEvent.Stopped -> {
                save(if (event == TrialEvent.Ready) WATCHING else OFF)
                pending.value = false
                runCatching { manager.cancel(CALL_REMINDER_ID) }
            }
            TrialEvent.Interrupted -> {
                pending.value = true
                remindIfAllowed()
            }
        }
    }

    @Synchronized fun dismiss() {
        if (pending.value) session(TrialEvent.Stopped)
    }

    /** Also called on resume so a disabled channel or denied permission can recover. */
    @Synchronized fun remindIfAllowed() {
        if (!pending.value || marker != WATCHING) return
        runCatching {
            if (!manager.areNotificationsEnabled()) return
            val strings = AppLocale.strings(app)
            manager.createNotificationChannel(NotificationChannel(
                CHANNEL, strings.text(R.string.trial_reminder_channel), NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                setSound(null, null)
                vibrationPattern = longArrayOf(0, 250)
            })
            if (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return
            val text = strings.text(if (dailyRecording()) R.string.trial_reminder_daily else R.string.trial_reminder_body)
            val alert = Notification.Builder(app, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_tacit)
                .setCategory(Notification.CATEGORY_ERROR)
                .setContentTitle(strings.text(R.string.trial_interruption))
                .setContentText(text).setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(open()).setAutoCancel(true).setOnlyAlertOnce(true)
                .setLocalOnly(true).setVisibility(Notification.VISIBILITY_PRIVATE)
                .build()
            manager.notify(CALL_REMINDER_ID, alert)
            save(NOTIFIED)
        }.onFailure { android.util.Log.w("TacitCallTrial", "Could not post interruption reminder") }
    }

    private fun open() = PendingIntent.getActivity(app, CALL_REMINDER_ID,
        Intent(app, MainActivity::class.java).setAction(OPEN)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    fun opensRecovery(intent: Intent) = intent.action == OPEN && pending.value

    private fun dailyRecording(): Boolean {
        if (!AudioRuntime.capturing()) return false
        val runtime = AudioRuntime.get(app)
        return runtime.recording && runtime.requested && !runtime.silenced && !runtime.playingOut &&
            app.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED
    }

    fun annotate(builder: Notification.Builder) {
        if (!pending.value) return
        val strings = AppLocale.strings(app)
        // Preserve the existing status if the microphone is busy or the daily recorder is paused.
        if (dailyRecording()) builder.setContentTitle(strings.text(R.string.trial_daily_only))
        builder.setContentText(strings.text(R.string.trial_interruption)).setContentIntent(open())
    }
}
