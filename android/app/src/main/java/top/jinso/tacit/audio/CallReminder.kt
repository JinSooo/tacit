package top.jinso.tacit.audio

import android.annotation.SuppressLint
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLocale

internal const val CALL_REMINDER_ID = 705
private const val CHANNEL = "tacit.audio.call.interrupted"
private const val OPEN = "top.jinso.tacit.REVIEW_CALL_RECORDING"
private const val KEY = "reminder"
private const val INSTALLATIONS = "auto_calls_v1"
private const val OFF = 0
private const val WATCHING = 1
private const val NOTIFIED = 2

/** The old interruption marker and a phone pairing alone can never opt someone in. */
internal class CallReminder(private val app: Application) {
    private val prefs = app.getSharedPreferences("local_call_trial", Context.MODE_PRIVATE)
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val choices = CallChoiceStore(directory = { app.noBackupFilesDir }, commit = ::persistChoice)

    @SuppressLint("UseKtx") // The KTX edit helper discards the commit result required for consent.
    private fun persistChoice(scope: Set<String>?): Boolean {
        val edit = prefs.edit()
        if (scope == null) edit.remove(KEY) else edit.putInt(KEY, WATCHING)
        if (scope.isNullOrEmpty()) edit.remove(INSTALLATIONS) else edit.putStringSet(INSTALLATIONS, scope)
        return edit.commit()
    }

    private var marker = OFF
    private var installations = emptySet<String>()
    private fun storedMarker() = prefs.getInt(KEY, OFF).takeIf { it == WATCHING || it == NOTIFIED } ?: OFF
    private fun request() = installations.takeIf { it.isNotEmpty() }?.let(::CallChoice)
    private val requested = MutableStateFlow<CallChoice?>(null)
    val waiting = requested.asStateFlow()
    private val progress = MutableStateFlow<CallRestore?>(null)
    val recovery = progress.asStateFlow()
    private val pending = MutableStateFlow(false)
    val needed = pending.asStateFlow()

    init {
        try {
            marker = storedMarker()
            if (marker != OFF) {
                pending.value = true
                installations = prefs.getStringSet(INSTALLATIONS, null).orEmpty()
                // A legacy reminder without any selection can only display an alert.
                if (installations.isNotEmpty()) {
                    if (choices.confirmed(installations)) {
                        requested.value = request()
                        progress.value = CallRestore.Recorder
                    } else stop()
                }
            }
        } catch (_: Exception) {
            // A transient read failure must not look like a durable stop.
            stop()
        }
    }

    // Either store may have been cleared since the network request was queued.
    private fun stillAuthorized(scope: Set<String>): Boolean = try {
        storedMarker() != OFF && prefs.getStringSet(INSTALLATIONS, null) == scope && choices.confirmed(scope)
    } catch (_: Exception) { false }

    private fun stop(): Boolean {
        // Disarm in memory even if both stores are inaccessible. Keep a visible retry
        // until at least one durable revocation succeeds.
        requested.value = null
        installations = emptySet()
        val revoked = choices.revoke()
        marker = if (revoked) OFF else WATCHING
        pending.value = !revoked
        progress.value = if (revoked) null else CallRestore.StopNotSaved
        if (revoked) runCatching { manager.cancel(CALL_REMINDER_ID) }
        return revoked
    }

    @Synchronized fun session(event: TrialEvent, apps: List<CallApp> = emptyList()): Boolean {
        when (event) {
            TrialEvent.Ready -> {
                // A temporarily disabled app can return on a later reconnect. Keep the original
                // installation identities until the user switches off or makes a new choice.
                val restoring = requested.value
                val scope = restoring?.installations ?: CallChoice.from(apps).installations
                // Only a manual opt-in may create a receipt. Re-check on every reconnect.
                val saved = if (restoring != null) stillAuthorized(scope) else choices.enable(scope)
                if (!saved) {
                    stop()
                    return false
                }
                if (restoring != null && marker == NOTIFIED) {
                    runCatching { prefs.edit(commit = true) { putInt(KEY, WATCHING) } }
                }
                marker = WATCHING
                installations = scope
                requested.value = null
                progress.value = null
                pending.value = false
                runCatching { manager.cancel(CALL_REMINDER_ID) }
            }
            TrialEvent.Stopped -> return stop()
            TrialEvent.Interrupted -> {
                val choice = request()
                progress.value = choice?.let { CallRestore.Connecting }
                pending.value = true
                requested.value = choice
                if (choice == null) remindIfAllowed()
            }
        }
        return true
    }

    @Synchronized fun restoring(choice: CallChoice, state: CallRestore) {
        if (requested.value === choice) progress.value = state
    }

    @Synchronized fun dismiss() {
        if (pending.value && requested.value == null) session(TrialEvent.Stopped)
    }

    fun dailyPromptVisible() = runCatching {
        manager.activeNotifications.any { it.id == RESUME_NOTIFICATION_ID }
    }.getOrDefault(false)

    /** Also called on resume so a disabled channel or denied permission can recover. */
    @Synchronized fun remindIfAllowed() {
        if (!pending.value || marker == OFF) return
        // Let the bounded connection attempts finish before raising a new alert.
        val problem = progress.value
        if (marker == WATCHING && problem == CallRestore.Connecting) return
        runCatching {
            if (!manager.areNotificationsEnabled()) return
            // Update a visible alert when the reason changes. Never repost a dismissed alert.
            if (marker == NOTIFIED && (problem == null ||
                    manager.activeNotifications.none { it.id == CALL_REMINDER_ID })) return
            val strings = AppLocale.strings(app)
            manager.createNotificationChannel(NotificationChannel(
                CHANNEL, strings.text(R.string.trial_reminder_channel), NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                setSound(null, null)
                vibrationPattern = longArrayOf(0, 250)
            })
            if (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return
            val text = strings.text(problem?.message() ?:
                if (dailyRecording()) R.string.trial_reminder_daily else R.string.trial_reminder_body)
            val alert = Notification.Builder(app, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_tacit)
                .setCategory(Notification.CATEGORY_ERROR)
                .setContentTitle(strings.text(R.string.trial_interruption))
                .setContentText(text).setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(open()).setAutoCancel(true).setOnlyAlertOnce(true)
                .setLocalOnly(true).setVisibility(Notification.VISIBILITY_PRIVATE)
                .build()
            manager.notify(CALL_REMINDER_ID, alert)
            // Posting an alert never writes an installation set or recreates consent.
            if (marker != NOTIFIED) {
                marker = NOTIFIED
                if (problem != CallRestore.StopNotSaved) prefs.edit(commit = true) { putInt(KEY, NOTIFIED) }
            }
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
        builder.setContentText(strings.text(progress.value?.message() ?: R.string.trial_interruption)).setContentIntent(open())
    }
}

internal fun CallRestore.message() = when (this) {
    CallRestore.Recorder -> R.string.trial_restore_recorder
    CallRestore.Microphone -> R.string.trial_restore_microphone
    CallRestore.Wifi -> R.string.trial_restore_wifi
    CallRestore.Connecting -> R.string.trial_restoring
    CallRestore.Wireless -> R.string.trial_restore_wireless
    CallRestore.Notifications -> R.string.trial_restore_notifications
    CallRestore.Apps -> R.string.trial_restore_apps
    CallRestore.Pair -> R.string.trial_restore_pair
    CallRestore.Connection -> R.string.trial_restore_failed
    CallRestore.StopNotSaved -> R.string.trial_stop_not_saved
}
