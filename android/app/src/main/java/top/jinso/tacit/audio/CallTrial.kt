package top.jinso.tacit.audio

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Log
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLocale

internal data class CallRun(val app: CallApp, val id: String = UUID.randomUUID().toString(),
    val start: Long = System.currentTimeMillis()) {
    fun time(firstFrame: Long) = start + firstFrame * 1000L / SAMPLE_RATE
    val meeting get() = "${app.packageName}/$id"
}

/** The notification can revoke only the opt-in it was created for. */
class StopCallRecording : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        intent.action?.let(CallTrial::stop)
    }
}

/** The opt-in is in memory and bound to one uninterrupted foreground recording. */
internal object CallTrial {
    private val busy = AtomicBoolean()
    var reminder: CallReminder? = null
        private set
    @Volatile private var refresh: (() -> Unit)? = null

    fun initialize(app: Application) {
        if (Build.VERSION.SDK_INT < 34) return
        reminder = CallReminder(app).also { it.remindIfAllowed() }
    }

    fun opensRecovery(intent: Intent) = reminder?.opensRecovery(intent) == true
    fun onResume() = reminder?.remindIfAllowed()

    fun dismissReminder() {
        reminder?.dismiss()
        PhoneTrial.window.report(TrialStage.Idle)
        refresh?.invoke()
    }

    fun stopAll() {
        PhoneTrial.window.stopRecording()
        reminder?.dismiss()
        PhoneTrial.window.report(TrialStage.Idle)
    }

    private class Notice(val window: TrialWindow, val attempt: TrialWindow.Attempt) {
        val action = UUID.randomUUID().toString()
        @Volatile var app: CallApp? = null
        var preparing: CallApp? = null
    }
    @Volatile private var notice: Notice? = null
    val currentApp get() = notice?.app
    val receiving get() = currentApp != null

    fun stop(action: String) {
        val session = notice ?: return
        if (session.action == action) session.window.finish(session.attempt, TrialStage.Idle)
    }

    fun addControls(context: Context, builder: Notification.Builder, stopAll: PendingIntent): Boolean {
        val session = notice ?: run {
            reminder?.annotate(builder)
            return false
        }
        val strings = AppLocale.strings(context)
        val stop = PendingIntent.getBroadcast(context, 0,
            Intent(context, StopCallRecording::class.java).setAction(session.action), PendingIntent.FLAG_IMMUTABLE)
        val source = session.app
        if (source != null) {
            builder.setContentTitle(strings.text(R.string.trial_recording_app, source.title))
                .setContentText(strings.text(R.string.trial_next))
        } else {
            builder.setContentText(strings.text(R.string.call_trial_waiting))
        }
        builder.setDeleteIntent(stop)
            .addAction(Notification.Action.Builder(null, strings.text(R.string.trial_end), stop).build())
            .addAction(Notification.Action.Builder(null, strings.text(R.string.trial_stop_all), stopAll).build())
        return true
    }

    fun bind(service: AudioRecorderService, runtime: AudioRuntime, changed: () -> Unit) {
        refresh = changed
        CallTrialProvider.accept = object : (ParcelFileDescriptor) -> IntArray? {
            override fun invoke(descriptor: ParcelFileDescriptor) =
                connect(service, runtime, descriptor, changed, this)
        }
    }

    fun unbind() {
        val old = CallTrialProvider.accept
        CallTrialProvider.accept = null
        refresh = null
        if (old != null) PhoneTrial.window.disconnected(old)
    }

    fun recordingRequirement(context: Context): TrialStage? {
        val runtime = AudioRuntime.get(context)
        if (!runtime.requested || !runtime.recording) return TrialStage.RecorderNeeded
        return missingPermission(context, runtime)
    }

    fun requirements(context: Context, apps: List<CallApp>): TrialStage? {
        recordingRequirement(context)?.let { return it }
        if (apps.isEmpty() || apps.distinctBy { it.uid }.size != apps.size ||
            apps.any { !CallApps.stillInstalled(context, it) }) return TrialStage.AppsNeeded
        return null
    }

    private fun missingPermission(context: Context, runtime: AudioRuntime): TrialStage? {
        if (!runtime.allowed() || context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED) return TrialStage.RecorderNeeded
        val notices = context.getSystemService(NotificationManager::class.java)
        if (!notices.areNotificationsEnabled() ||
            (notices.getNotificationChannel("tacit.audio")?.importance ?: 0) <= NotificationManager.IMPORTANCE_NONE)
            return TrialStage.NotificationNeeded
        return null
    }

    private fun connect(service: AudioRecorderService, runtime: AudioRuntime, descriptor: ParcelFileDescriptor,
        changed: () -> Unit, owner: Any): IntArray? {
        val generation = runtime.generation
        val window = PhoneTrial.window
        fun current() = CallTrialProvider.accept === owner && runtime.recording && runtime.requested &&
            runtime.generation == generation
        fun permitted() = runtime.generation == generation && missingPermission(service, runtime) == null

        if (Build.VERSION.SDK_INT < 34 || !current() || !permitted() ||
            !busy.compareAndSet(false, true)) return null
        val attempt = window.claim(owner) ?: run { busy.set(false); return null }
        val failure = requirements(service, attempt.apps)
        if (failure != null) {
            busy.set(false)
            window.finish(attempt, failure)
            return null
        }

        thread(name = "tacit-call-session") {
            try {
                receive(descriptor, window, attempt, ::current,
                    { permitted() && (currentApp ?: notice?.preparing)?.let { CallApps.stillInstalled(service, it) } != false },
                    changed, handoff = checkNotNull(service.microphoneHandoff),
                    begin = { run ->
                        synchronized(runtime.control) {
                            check(current())
                            runtime.activeCaptureRun = run.id
                        }
                    }, save = { run, samples, first, final ->
                        runtime.captured(samples, run.time(first), generation, run.id,
                            final = final, firstFrame = first, meeting = run.meeting)
                    }, finish = runtime::captureFinished)
            } catch (_: Exception) {
                if (current() && window.state.value == TrialStage.Interrupted) Log.w("TacitCallTrial", "Call session interrupted")
            } finally {
                busy.set(false)
            }
        }
        return attempt.apps.map { it.uid }.toIntArray()
    }

    /** One transport for the opt-in. A fresh capture run, clock and PCM buffers for each call. */
    fun receive(descriptor: ParcelFileDescriptor, window: TrialWindow, attempt: TrialWindow.Attempt,
        current: () -> Boolean, permitted: () -> Boolean, changed: () -> Unit,
        begin: (CallRun) -> Unit, save: (CallRun, ShortArray, Long, Boolean) -> Unit,
        finish: (String) -> Unit, handoff: MicrophoneHandoff = MicrophoneHandoff()) {
        var lastCheck = 0L
        fun active() = current() && window.active(attempt)
        fun enabled(): Boolean {
            if (!active()) return false
            val now = SystemClock.elapsedRealtime()
            if (now - lastCheck >= 200) {
                if (!permitted()) return false
                lastCheck = now
            }
            return true
        }
        val session = Notice(window, attempt)
        fun prepare(uid: Int): CallApp {
            val source = checkNotNull(attempt.apps.singleOrNull { it.uid == uid })
            if (session.preparing != source) {
                session.preparing = source
                check(active() && permitted())
                handoff.takeForCall()
            }
            return source
        }
        try {
            TrialPipe(descriptor).use { socket ->
                if (!active() || !permitted()) return
                check(socket.inputStream.read() == STANDBY)
                if (!current() || !permitted() || !window.ready(attempt)) return
                notice = session
                changed()
                if (!active() || !permitted()) return
                socket.outputStream.write(BEGIN)
                while (enabled()) {
                    var run: CallRun? = null
                    val levels = try {
                        CallTrialAudio(::enabled, waiting = { uid ->
                            if (uid != null) prepare(uid)
                            else if (session.preparing != null) {
                                session.preparing = null
                                handoff.resumeDaily()
                            }
                        }, begin = { uid ->
                            // No audio is opened until this particular app is acknowledged.
                            val source = prepare(uid)
                            session.app = source
                            check(active() && permitted() && window.startCall(attempt))
                            val call = CallRun(source)
                            run = call
                            begin(call)
                            changed()
                            // A stop or revoked permission during the notification update wins.
                            check(active() && permitted())
                            socket.outputStream.write(BEGIN)
                        }, keepTail = permitted, save = { samples, first, final ->
                            // Manual stop keeps earlier complete frames. A discarded generation never does.
                            if (permitted()) save(checkNotNull(run), samples, first, final)
                        }).receive(socket.inputStream)
                    } finally {
                        session.app = null
                        run?.id?.let(finish)
                    }
                    if (run == null || !active() || !permitted() || !window.endCall(attempt, levels)) return
                    changed()
                }
            }
        } finally {
            handoff.resumeDaily()
            // Publish the warning before the normal microphone notification is rebuilt.
            // User stops have already finished this attempt, so they cannot trigger an alert.
            window.finish(attempt, if (notice === session) TrialStage.Interrupted else TrialStage.ConnectionFailed)
            if (notice === session) {
                notice = null
                changed()
            }
        }
    }
}
