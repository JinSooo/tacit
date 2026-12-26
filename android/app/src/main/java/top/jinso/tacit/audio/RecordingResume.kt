package top.jinso.tacit.audio

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.i18n.AppLocale

internal const val RESUME_NOTIFICATION_ID = 702
private const val RESUME_CHANNEL = "tacit.audio.resume"

/**
 * A reboot or an app update ends Tacit's process, and Android does not let an app turn the
 * microphone back on from the background. Ask the user once; opening Tacit resumes capture.
 */
class RecordingResumeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            offerRecordingResume(context)
        }
    }
}

internal fun shouldResumeRecording(context: Context): Boolean {
    val app = context.applicationContext as TacitApp
    return !AudioRuntime.capturing() && app.prefs.audioCaptureWanted && app.prefs.enabled(AUDIO_SOURCE) &&
        context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
}

/** Posts the reminder when the user had recording on and nothing is capturing now. Returns whether it posted. */
internal fun offerRecordingResume(context: Context): Boolean {
    if (!shouldResumeRecording(context)) return false
    val app = context.applicationContext as TacitApp
    val strings = AppLocale.strings(context)
    val manager = context.getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(
        NotificationChannel(RESUME_CHANNEL, strings.text(R.string.recording_resume_channel), NotificationManager.IMPORTANCE_DEFAULT)
            .apply { setSound(null, null); enableVibration(false) },
    )
    val open = PendingIntent.getActivity(
        context, RESUME_NOTIFICATION_ID,
        Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    manager.notify(
        RESUME_NOTIFICATION_ID,
        Notification.Builder(context, RESUME_CHANNEL)
            .setContentTitle(strings.text(R.string.recording_resume_title))
            .setContentText(strings.text(R.string.recording_resume_body))
            .setSmallIcon(R.drawable.ic_stat_tacit)
            .setContentIntent(open).setAutoCancel(true)
            .setCategory(Notification.CATEGORY_REMINDER)
            .build(),
    )
    return true
}

internal fun clearRecordingResume(context: Context) {
    context.getSystemService(NotificationManager::class.java).cancel(RESUME_NOTIFICATION_ID)
}
