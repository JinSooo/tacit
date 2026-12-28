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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLocale

internal data class CallRun(val app: CallApp, val id: String = UUID.randomUUID().toString(),
    val start: Long = System.currentTimeMillis()) {
    fun time(firstFrame: Long) = start + firstFrame * 1000L / SAMPLE_RATE
    val meeting get() = "${app.packageName}/$id"
}

/** Actions belong to one live foreground session. Swiping the notification never grants or revokes consent. */
class StopCallRecording : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        intent.action?.let(CallTrial::notificationAction)
    }
}

/** A saved choice can restore a connection only through the current foreground recorder. */
internal object CallTrial {
    private val busy = AtomicBoolean()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var recovery: CallRecovery? = null
    var reminder: CallReminder? = null
        private set
    @Volatile private var refresh: (() -> Unit)? = null

    fun initialize(app: Application) {
        if (Build.VERSION.SDK_INT < 34) return
        val alerts = CallReminder(app)
        reminder = alerts
        recovery = CallRecovery(scope, PhoneTrial.window, alerts.waiting,
            wifiChanges = { localWifiChanges(app) },
            wifi = { localWifiConnected(app) },
            eligible = { it.matching(CallApps.installed(app)) },
            connect = { owner, apps ->
                if (CallTrialProvider.accept === owner) PhoneTrial.enable(app, null, apps)
                else PhoneTrial.window.report(TrialStage.RecorderNeeded)
            },
            status = { choice, state ->
                val missingMic = state == CallRestore.Recorder &&
                    app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
                alerts.restoring(choice, if (missingMic) CallRestore.Microphone else state)
            })
        if (alerts.waiting.value == null) alerts.remindIfAllowed()
        scope.launch {
            alerts.recovery.watchCallInterruptions(
                refresh = { refresh?.invoke() }, dailyPromptVisible = alerts::dailyPromptVisible,
                alert = alerts::remindIfAllowed)
        }
    }

    fun session(event: TrialEvent): Boolean = reminder?.session(event,
        if (event == TrialEvent.Ready) PhoneTrial.window.selectedApps() else emptyList()) == true

    fun recorderStarted() { recovery?.recorder(CallTrialProvider.accept) }

    fun opensRecovery(intent: Intent) = reminder?.opensRecovery(intent) == true ||
        intent.action == REVIEW_PAIRING && PhoneTrial.window.state.value in setOf(
            TrialStage.EnterCode, TrialStage.Paired, TrialStage.PairFailed, TrialStage.PairPortNeeded, TrialStage.ManualPair)
    fun onResume() {
        if (reminder?.waiting?.value != null) recovery?.onResume()
        else reminder?.remindIfAllowed()
    }

    fun dismissReminder() {
        reminder?.dismiss()
        PhoneTrial.window.report(TrialStage.Idle)
        refresh?.invoke()
    }

    fun stopAll() = cancel(dailyStop = true)

    /** Clearing old audio retires this input, never the user's call recording choice.
     * Leave both a pending reconnect and a concurrent explicit stop alone. */
    fun interruptForClear() = synchronized(PhoneTrial.window) {
        recovery?.recorder(null)
        PhoneTrial.window.stopRecording(interrupted = true)
    }

    /** Only an explicit new pairing may replace the old opt-in. An automatic reconnect
     * can finish while its guide is open. A stale tap must never stop a live call. */
    fun replaceFailedPairing(): Boolean = synchronized(PhoneTrial.window) {
        val alerts = reminder ?: return false
        when (alerts.recovery.value) {
            CallRestore.Pair, CallRestore.Connection -> Unit
            else -> return false
        }
        when (PhoneTrial.window.state.value) {
            TrialStage.Waiting, TrialStage.Recording, TrialStage.Connecting,
            TrialStage.EnterCode, TrialStage.Pairing -> return false
            else -> Unit
        }
        cancel()
        !alerts.needed.value
    }

    fun cancel(dailyStop: Boolean = false) {
        val window = PhoneTrial.window
        synchronized(window) {
            val pending = reminder?.needed?.value == true
            if (dailyStop) window.stopRecording() else window.cancel()
            // A deferred or in-progress reconnect has no live session to emit Stopped.
            if (pending) reminder?.session(TrialEvent.Stopped)
            window.report(TrialStage.Idle)
        }
        if (!dailyStop) refresh?.invoke()
    }

    private class Invitation(val offer: ListenOffer, val source: CallApp) {
        val action = UUID.randomUUID().toString()
        val accepted = AtomicBoolean()
    }

    private class Notice(val window: TrialWindow, val attempt: TrialWindow.Attempt, val changed: () -> Unit) {
        val action = UUID.randomUUID().toString()
        val dismissed = UUID.randomUUID().toString()
        @Volatile var app: CallApp? = null
        @Volatile var invitation: Invitation? = null
        @Volatile var channels = CallChannels.Duplex
        var preparing: CallApp? = null

        fun withdraw() {
            if (invitation == null) return
            invitation = null
            changed()
        }
    }
    @Volatile private var notice: Notice? = null
    private val activeNotice get() = notice?.takeIf { it.window.active(it.attempt) }
    val currentApp get() = activeNotice?.app
    val receiving get() = currentApp != null

    fun stop(action: String) {
        val session = notice ?: return
        if (session.action == action) session.window.finish(session.attempt, TrialStage.Idle)
    }

    fun notificationAction(action: String) {
        val session = notice ?: return
        if (!session.window.active(session.attempt)) return
        val invitation = session.invitation
        when (action) {
            session.action -> stop(action)
            session.dismissed -> session.changed()
            invitation?.action -> invitation.accepted.set(true)
        }
    }

    fun addControls(context: Context, builder: Notification.Builder, stopAll: PendingIntent): Boolean {
        val session = activeNotice ?: run {
            reminder?.annotate(builder)
            return false
        }
        val strings = AppLocale.strings(context)
        builder.setVisibility(Notification.VISIBILITY_PRIVATE).setLocalOnly(true)
        fun action(id: String) = PendingIntent.getBroadcast(context, 0,
            Intent(context, StopCallRecording::class.java).setAction(id), PendingIntent.FLAG_IMMUTABLE)
        val source = session.app
        val invitation = session.invitation
        when {
            source != null -> builder.setContentTitle(strings.text(R.string.trial_recording_app, source.title))
                .setContentText(strings.text(when (session.channels) {
                    CallChannels.MicReleased -> R.string.trial_mic_released
                    CallChannels.Listening -> R.string.trial_listening
                    CallChannels.Duplex -> R.string.trial_next
                }))
            invitation != null && Build.VERSION.SDK_INT >= 34 -> {
                builder.setContentText(strings.text(R.string.trial_listen_offer, invitation.source.title))
                    .addAction(Notification.Action.Builder(null, strings.text(R.string.trial_listen_action),
                        action(invitation.action)).setAuthenticationRequired(true).build())
            }
            else -> builder.setContentText(strings.text(when (session.window.lastCall.value) {
                CallLevels.TooShort -> R.string.trial_too_short
                CallLevels.Quiet -> R.string.trial_quiet
                CallLevels.Partial -> R.string.trial_partial
                CallLevels.MicrophoneOnly, CallLevels.PlaybackOnly -> R.string.trial_one_side
                else -> R.string.call_trial_waiting
            }))
        }
        builder.setDeleteIntent(action(session.dismissed))
            .addAction(Notification.Action.Builder(null, strings.text(R.string.trial_end), action(session.action)).build())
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
        recovery?.recorder(null)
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
            var reservation: PendingAudioWrites.Reservation? = null
            var callOwner: CaptureSession? = null
            fun installed() = notice?.let { it.app ?: it.preparing }?.let { CallApps.stillInstalled(service, it) } != false
            try {
                receive(descriptor, window, attempt, ::current, { permitted() && installed() },
                    changed, handoff = checkNotNull(service.microphoneHandoff),
                    begin = { run ->
                        synchronized(runtime.control) {
                            check(current())
                            callOwner = runtime.beginCall(run.id)
                        }
                    }, keepTail = {
                        callOwner?.let(runtime::mayFinishCall) == true &&
                            missingPermission(service, runtime) == null && installed()
                    }, reserve = { run, first ->
                        if (reservation == null) {
                            reservation = runtime.reserveCapture(generation, minOf(run.time(first), System.currentTimeMillis()))
                            if (first == 0L) runtime.finishStoragePause(generation)
                        }
                    }, release = {
                        reservation?.close()
                        reservation = null
                    }, save = { run, samples, first, final ->
                        val reserved = checkNotNull(reservation)
                        reservation = null
                        runtime.captured(samples, run.time(first), generation, run.id,
                            reserved, final = final, firstFrame = first, call = run, callOwner = callOwner)
                    }, finish = runtime::captureFinished, report = runtime::callOutcome)
            } catch (_: RecordingStorageFull) {
                // The existing transport closes, releasing the shell inputs. A later call needs the usual consent checks.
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
        finish: (String) -> Unit, handoff: MicrophoneHandoff = MicrophoneHandoff(),
        report: (CallRun, CallLevels) -> Unit = { _, _ -> },
        reserve: (CallRun, Long) -> Unit = { _, _ -> }, release: () -> Unit = {},
        keepTail: () -> Boolean = permitted) {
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
        val session = Notice(window, attempt, changed)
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
                // Checking Android permissions can outlast the recorder that claimed the pipe.
                if (!permitted() || !current() || !window.ready(attempt)) return
                notice = session
                changed()
                if (!active() || !permitted()) return
                socket.outputStream.write(BEGIN)
                while (enabled()) {
                    var run: CallRun? = null
                    var result = CallLevels.Partial
                    val levels = try {
                        CallTrialAudio(::enabled, waiting = { uid ->
                            session.withdraw()
                            if (uid != null) prepare(uid)
                            else if (session.preparing != null) {
                                session.preparing = null
                                handoff.resumeDaily()
                            }
                        }, offer = { offer ->
                            val source = prepare(offer.uid)
                            val invitation = session.invitation?.takeIf { it.offer == offer } ?: Invitation(offer, source).also {
                                session.invitation = it
                                changed()
                            }
                            val accepted = invitation.accepted.compareAndSet(true, false)
                            // The player can vanish before the shell rechecks it and sends BEGIN.
                            if (accepted) session.withdraw()
                            check(active() && (!accepted || permitted()))
                            socket.outputStream.write(if (accepted) BEGIN else WAITING)
                        }, channels = { mode ->
                            session.channels = mode
                            changed()
                        }, begin = { uid ->
                            // No audio is opened until this particular app is acknowledged.
                            val source = prepare(uid)
                            session.invitation = null
                            session.channels = CallChannels.Duplex
                            session.app = source
                            check(active() && permitted() && window.startCall(attempt))
                            val call = CallRun(source)
                            run = call
                            begin(call)
                            reserve(call, 0)
                            changed()
                            // A stop or revoked permission during the notification update wins.
                            check(active() && permitted())
                            socket.outputStream.write(BEGIN)
                        }, keepTail = keepTail, beforeBlock = { first -> reserve(checkNotNull(run), first) },
                        save = { samples, first, final ->
                            // A whole block can also be the last accepted input before stop.
                            // The read loop, unlike the save, still requires a live session.
                            if (keepTail()) save(checkNotNull(run), samples, first, final)
                        }).receive(socket.inputStream).also { result = it }
                    } finally {
                        release()
                        session.app = null
                        run?.let { call ->
                            try { report(call, result) } finally { finish(call.id) }
                        }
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
