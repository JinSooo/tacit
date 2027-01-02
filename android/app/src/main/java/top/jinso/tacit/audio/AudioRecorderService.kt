package top.jinso.tacit.audio

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.os.Handler
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import top.jinso.tacit.MainActivity
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLocale
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.RecordingObservation
import top.jinso.tacit.data.RecordingObservations

/**
 * Started by AudioController.start(visibleActivity), never at boot. While it records it is sticky: if the process dies
 * (a crash or the system reclaiming memory) Android restarts it with a null intent and it resumes on its own, unless
 * the user turned recording off. Where Android refuses a microphone service from the background, opening Tacit resumes.
 */
class AudioRecorderService : Service() {
    override fun attachBaseContext(newBase: Context) = super.attachBaseContext(AppLocale.wrapLegacy(newBase))

    private lateinit var runtime: AudioRuntime
    @Volatile private var runningToken: Long? = null
    private val recorderLock = Any()
    private var recorder: AudioRecord? = null
    internal val microphoneHandoff by lazy {
        if (Build.VERSION.SDK_INT < 34) null else MicrophoneHandoff(
            stopRead = ::stopInput,
            yielded = runtime.microphoneYielded,
            callerStillRecording = {
                // A stale communication mode alone must not prevent recording after hangup.
                runCatching {
                    val audio = getSystemService(AudioManager::class.java)
                    audio.mode == AudioManager.MODE_IN_COMMUNICATION && audio.activeRecordingConfigurations.isNotEmpty()
                }.getOrDefault(false)
            },
        )
    }
    @Volatile private var stopRequested: CountDownLatch? = null
    // A queued update must not repost the notification after the capture thread removes it.
    private val notificationLock = Any()
    private var notificationTitle = R.string.recording_notification_starting
    override fun onCreate() {
        super.onCreate()
        runtime = AudioRuntime.get(this)
        runtime.stopMicrophone = ::stopCaptureInput
        if (Build.VERSION.SDK_INT >= 34) CallTrial.bind(this, runtime) {
            runtime.changed()
            updateNotification(force = true)
        }
    }
    override fun onBind(intent: Intent?): IBinder? = null

    /** Debug builds only: `dumpsys activity service top.jinso.tacit/.audio.AudioRecorderService voice-stats`. */
    override fun dump(fd: java.io.FileDescriptor?, writer: java.io.PrintWriter?, args: Array<out String>?) {
        if (top.jinso.tacit.BuildConfig.DEBUG && args?.firstOrNull() == "voice-stats" && writer != null) {
            // The audio lock can be held for seconds, longer than dumpsys waits; report through logcat instead.
            val runtime = AudioRuntime.get(this)
            val log = { line: String -> android.util.Log.i("TacitVoiceStats", line); Unit }
            Thread {
                VoiceDiagnostics.report(runtime).lines().forEach(log)
                val uploads = runtime.app.vault.withOperationJournal { audioUploadTimes() }.orEmpty()
                log(audioUploadReport(uploads))
            }.start()
            writer.println("voice-stats: see logcat tag TacitVoiceStats")
        } else super.dump(fd, writer, args)
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action != null && action.startsWith(END_INTERVIEW)) {
            // A delayed notification action must never stop another take or start a service.
            runtime.interviews.end(action.removePrefix(END_INTERVIEW))
            updateNotification()
            if (runningToken == null) stopSelf()
            return if (runningToken != null && runtime.requested) START_STICKY else START_NOT_STICKY
        }
        if (intent?.action == "stop") {
            val controller = AudioController(this)
            controller.stop()
            controller.stopWarning()?.let { warning ->
                android.widget.Toast.makeText(this, AppLocale.strings(this).text(warning), android.widget.Toast.LENGTH_LONG).show()
            }
            runtime.app.recentOperations.record(DiagnosticButton.CAPTURE_PAUSE)
            stopSelf()
            return START_NOT_STICKY
        }
        val token = if (intent == null) resumeAfterRestart() else intent.getLongExtra("generation", -1)
        runtime.app.captureState.microphoneChanged()
        if (!runtime.requested || token != runtime.generation) {
            if (!runtime.requested) stopSelf()
            return if (runningToken != null && runtime.requested) START_STICKY else START_NOT_STICKY
        }
        val permission = microphoneGranted()
        if (!runtime.allowed() || !permission) {
            runtime.requested = false
            if (!permission) runtime.report(R.string.recording_mic_revoked)
            stopSelf()
            return START_NOT_STICKY
        }
        if (runningToken == token) return START_STICKY
        try {
            retireNotificationOwner()
            notificationTitle = runtime.startingMessage()
            val notification = recordingNotification(notificationTitle)
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else startForeground(NOTIFICATION_ID, notification)
            // The service may outlive its capture thread. Never reuse an already opened latch.
            val stop = CountDownLatch(1)
            stopRequested?.countDown()
            stopRequested = stop
            runningToken = token
            Thread({ capture(token, stop) }, "tacit-microphone").start()
        } catch (e: Exception) {
            runningToken = null
            runtime.requested = false
            // A refused background restart is not the user's failure: opening Tacit resumes without a message.
            if (intent != null) runtime.report(R.string.recording_start_failed)
            stopSelf(); return START_NOT_STICKY
        }
        return START_STICKY
    }

    /** The OS restarted this sticky service after the process died; pick up again only if the user still wants it. */
    private fun resumeAfterRestart(): Long = synchronized(runtime.control) {
        if (runtime.clearingAudio || !runtime.app.prefs.audioCaptureWanted || !runtime.allowed() ||
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return -1
        if (!runtime.requested) { runtime.requested = true; runtime.newSession() }
        runtime.generation
    }
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        updateNotification(force = true)
    }

    // A call must update its notification before acknowledging capture. Drain any
    // in-flight post before this service or its replacement reuses the same ID.
    private fun retireNotificationOwner() = synchronized(notificationLock) { runningToken = null }

    private fun updateNotification(force: Boolean = false): Unit = synchronized(notificationLock) {
        if (runningToken != runtime.generation || !runtime.requested) return@synchronized
        val title = when {
            runtime.storagePaused -> R.string.recording_storage_paused
            !runtime.recording -> runtime.startingMessage()
            runtime.interviews.state.value != null -> R.string.interview_recording
            else -> recordingNotificationTitle(true, runtime.silenced, runtime.playingOut)
        }
        if (force || title != notificationTitle) {
            getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, recordingNotification(title))
            notificationTitle = title
        }
    }

    private fun recordingNotification(title: Int): Notification {
        val strings = AppLocale.strings(this)
        val manager = getSystemService(NotificationManager::class.java)
        val channel = "tacit.audio"
        manager.createNotificationChannel(NotificationChannel(channel, strings.text(R.string.recording_notifications), NotificationManager.IMPORTANCE_LOW))
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val stop = PendingIntent.getService(this, NOTIFICATION_ID, Intent(this, AudioRecorderService::class.java).setAction("stop"), flags)
        val open = PendingIntent.getActivity(this, NOTIFICATION_ID, Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP), flags)
        val builder = Notification.Builder(this, channel)
            .setContentTitle(strings.text(title))
            .setContentText(strings.text(if (title == R.string.interview_recording) R.string.interview_notification
                else R.string.recording_notification_body))
            .setContentIntent(open)
            .setSmallIcon(R.drawable.ic_stat_tacit)
            .setOngoing(true).setOnlyAlertOnce(true).setCategory(Notification.CATEGORY_SERVICE)
        if (!CallTrial.addControls(this, builder, stop)) {
            runtime.interviews.state.value?.let { take ->
                val end = PendingIntent.getService(this, NOTIFICATION_ID, Intent(this, AudioRecorderService::class.java)
                    .setAction(END_INTERVIEW + take.id), flags)
                builder.addAction(Notification.Action.Builder(null, strings.text(R.string.interview_end), end).build())
            }
            builder.addAction(Notification.Action.Builder(null, strings.text(R.string.stop), stop).build())
        }
        if (title == R.string.recording_storage_paused) {
            builder.setContentTitle(strings.text(title))
                .setContentText(strings.text(R.string.recording_storage_pause_body))
        }
        return builder.build()
    }

    private fun microphoneGranted() =
        checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun captureWanted(token: Long) = runningToken == token && runtime.requested && token == runtime.generation

    private fun capture(token: Long, stop: CountDownLatch) {
        fun wanted() = captureWanted(token) && runtime.allowed() && microphoneGranted()
        try {
            while (wanted()) {
                try {
                    captureWithMicrophoneRecovery(
                        shouldCapture = ::wanted,
                        onRetry = {
                            synchronized(runtime.control) {
                                if (captureWanted(token)) {
                                    runtime.silenced = true
                                    runtime.playingOut = false
                                    runtime.changed()
                                }
                            }
                            mainExecutor.execute { updateNotification() }
                        },
                        waitForRetry = { stop.await(it, TimeUnit.MILLISECONDS) },
                        handoff = microphoneHandoff,
                    ) { onSamples ->
                        // Reopen only on an explicit boundary. In particular, no frames buffered
                        // before Start can enter a take. Every retry starts in ordinary mode.
                        var take: Interview? = null
                        var switched = false
                        try {
                            while (wanted() && microphoneHandoff?.yieldDaily != true) {
                                if (!captureAttempt(token, onSamples, take)) break
                                switched = true
                                take = runtime.interviews.current(token)
                            }
                        } catch (error: MicrophoneOpenFailed) {
                            if (!switched) throw error
                            throw MicrophoneReadInterrupted()
                        } finally {
                            runtime.interviews.interrupt(token)
                        }
                    }
                    break
                } catch (_: RecordingStorageFull) {
                    mainExecutor.execute { updateNotification() }
                    if (!awaitRecordingStorage(::wanted, { runtime.storageReady }) {
                            stop.await(500, TimeUnit.MILLISECONDS)
                        }) {
                        break
                    }
                }
            }
            if (captureWanted(token) && !microphoneGranted()) runtime.report(R.string.recording_mic_revoked)
        } catch (error: Exception) {
            if (captureWanted(token)) {
                runtime.report(when {
                    !microphoneGranted() -> R.string.recording_mic_revoked
                    error is MicrophoneOpenFailed -> R.string.recording_start_failed
                    else -> R.string.recording_interrupted
                })
            }
        } finally {
            runtime.finishStoragePause(token)
            runtime.microphoneStopped(token)
            // Serialize service teardown with onStartCommand. An older worker
            // cannot remove a new recorder's foreground notification.
            mainExecutor.execute {
                if (runningToken == token && stopRequested === stop) {
                    runningToken = null
                    stopRequested = null
                    if (!runtime.requested) {
                        synchronized(notificationLock) { stopForeground(STOP_FOREGROUND_REMOVE) }
                        stopSelf()
                    }
                }
            }
            runtime.requestRelisten()
        }
    }

    private fun captureAttempt(token: Long, onSamples: () -> Unit, take: Interview?): Boolean {
        var input: AudioRecord? = null
        var callback: AudioManager.AudioRecordingCallback? = null
        val observed = RecordingObservations { runtime.app.recentOperations.record(it) }
        val silence = CaptureSilenceGate(observed::silenced)
        var reservation: PendingAudioWrites.Reservation? = null
        val segments = runtime.dailyBuffer(token, take) {
            checkNotNull(reservation).also { reservation = null }
        }
        fun reserve() {
            if (reservation == null) reservation = runtime.reserveCapture(token, System.currentTimeMillis())
        }
        val output = MediaOutput(getSystemService(AudioManager::class.java))
        val block = ShortArray(1600)
        var started = false
        var checkedInterviewEnd = false
        var samplesRead = 0
        var lastRevision = silence.revision
        try {
            reserve()
            val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(minimum > 0)
            val builder = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.MIC)
                .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(maxOf(minimum * 2, SAMPLE_RATE))
            if (Build.VERSION.SDK_INT >= 30) builder.setPrivacySensitive(false)
            if (!microphoneGranted()) return false
            input = builder.build()
            check(input.state == AudioRecord.STATE_INITIALIZED)
            // Prefer built-in microphone; avoid switching a Bluetooth headset into call mode.
            val audioManager = getSystemService(android.media.AudioManager::class.java)
            audioManager.getDevices(android.media.AudioManager.GET_DEVICES_INPUTS)
                .firstOrNull { it.type == android.media.AudioDeviceInfo.TYPE_BUILTIN_MIC }?.let { input.setPreferredDevice(it) }
            if (Build.VERSION.SDK_INT >= 29) {
                val session = input.audioSessionId
                callback = object : AudioManager.AudioRecordingCallback() {
                    override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
                        configs.firstOrNull { it.clientAudioSessionId == session }?.let { config ->
                            silence.update(config.isClientSilenced)
                        }
                    }
                }
                // Register before start. A call handoff releases this input even if Android already muted it.
                input.registerAudioRecordingCallback(mainExecutor, callback)
            }
            synchronized(recorderLock) {
                if (!captureWanted(token) || microphoneHandoff?.yieldDaily == true) return false
                recorder = input
                input.startRecording()
                check(input.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            }
            started = true
            synchronized(runtime.control) {
                // A stop/pause may race the native start. Only a still-wanted, successful start persists intent.
                if (!captureWanted(token) || !runtime.allowed() || !microphoneGranted()) return false
                val intent = runtime.app.prefs.recordingIntent
                if (!runtime.recording && !intent.wanted) {
                    if (!intent.start()) {
                        runtime.requested = false
                        runtime.report(R.string.recording_start_failed)
                        return false
                    }
                    runtime.app.captureState.sourceChanged()
                }
                runtime.message = null
                silence.observeCurrent {
                    runtime.silenced = it
                    observed.started(it)
                }
                runtime.microphoneStarted(token)
            }
            runtime.finishStoragePause(token)
            mainExecutor.execute {
                updateNotification(force = true)
                clearRecordingResume(this)
                if (Build.VERSION.SDK_INT >= 34 && captureWanted(token)) CallTrial.recorderStarted()
            }
            runtime.schedule()
            lastRevision = silence.revision
            output.observe(Handler(mainLooper))
            fun checkInputs() {
                runtime.app.captureState.microphoneChanged(poll = true)
                if (Build.VERSION.SDK_INT >= 29) input.activeRecordingConfiguration?.let { silence.update(it.isClientSilenced) }
                val playing = output.playingOut()
                if (playing != runtime.playingOut) {
                    runtime.playingOut = playing
                    runtime.changed()
                    mainExecutor.execute { updateNotification() }
                }
            }
            checkInputs()
            var reads = 0
            while (captureWanted(token) && microphoneHandoff?.yieldDaily != true) {
                reserve()
                val wasPlaying = runtime.playingOut
                val n = readMicrophone(
                    hasPermission = ::microphoneGranted,
                    onFailure = { if (microphoneHandoff?.yieldDaily != true) observed.readFailed(it, captureWanted(token)) },
                ) {
                    input.read(block, 0, minOf(block.size, segments.remaining), AudioRecord.READ_BLOCKING)
                }
                // Do not mix the block that straddled a request into the preceding daily clip.
                if (microphoneHandoff?.yieldDaily == true || !captureWanted(token)) break
                // A dying AudioRecord may return a final block before ERROR_DEAD_OBJECT. Reset the retry delay
                // after one second of successful reads, including valid system-silenced reads.
                if (samplesRead < SAMPLE_RATE) {
                    samplesRead += n
                    if (samplesRead >= SAMPLE_RATE) onSamples()
                }
                // Check *after* the read, before sealing a full file. Both callbacks and the regular
                // poll can interrupt the interval since the last known-good boundary.
                val changing = runtime.interviews.current(token) != take
                val check = ++reads >= POLL_EVERY_READS || n == segments.remaining || output.changed || changing
                if (check) {
                    reads = 0
                    if (!runtime.allowed() || !microphoneGranted()) {
                        segments.discard()
                        break
                    }
                    checkInputs()
                }
                val now = System.currentTimeMillis()
                // Never let a new communication session, silence or playback inherit this take.
                // AudioManager.mode is used only to veto a take, never to infer consent.
                val blocked = silence.drop(lastRevision) || CallTrial.receiving || wasPlaying || runtime.playingOut
                val communication = (take != null || changing) && audioManager.mode != AudioManager.MODE_NORMAL
                when (runtime.interviews.afterRead(token, take, blocked || communication)) {
                    InterviewCapture.Boundary.INTERRUPT -> {
                        segments.interrupt()
                        return true
                    }
                    InterviewCapture.Boundary.REOPEN -> {
                        // The read straddling End is not known to belong to the interview.
                        checkedInterviewEnd = take != null && check
                        if (take == null && n > 0) segments.append(block, n, now)
                        return true
                    }
                    InterviewCapture.Boundary.CONTINUE -> Unit
                }
                when {
                    blocked -> {
                        segments.interrupt()
                        if (runtime.silenced != silence.silenced) {
                            runtime.silenced = silence.silenced
                            runtime.changed()
                            mainExecutor.execute { updateNotification() }
                        }
                        lastRevision = silence.revision
                    }
                    n > 0 -> {
                        segments.append(block, n, now)
                        if (check) segments.checkpoint(watched = AudioRuntime.watched)
                    }
                }
                block.fill(0)
            }
            return false
        } catch (error: Exception) {
            if (!started && error !is RecordingStorageFull) throw MicrophoneOpenFailed(error)
            throw error
        } finally {
            if (Build.VERSION.SDK_INT >= 29) callback?.let { cb -> runCatching { input?.unregisterAudioRecordingCallback(cb) } }
            synchronized(recorderLock) {
                recorder = null
                runCatching { input?.stop() }
                runCatching { input?.release() }
            }
            output.close()
            block.fill(0)
            try {
                observed.transition(RecordingObservation.STOPPED)
                runtime.app.captureState.microphoneChanged()
                when {
                    !microphoneGranted() || !runtime.allowed() -> segments.discard()
                    // A failed read, shutdown or handoff never seals unchecked interview frames.
                    take != null && !checkedInterviewEnd -> segments.interrupt()
                    // Yield immediately to the caller. Do not query the media system during a handoff.
                    microphoneHandoff?.yieldDaily == true || silence.drop(lastRevision) ||
                        CallTrial.receiving || runtime.playingOut ||
                        output.playingOut() -> segments.interrupt()
                    else -> segments.finish()
                }
            } catch (_: Exception) {
                segments.discard()
                runtime.report(R.string.recording_tail_failed)
            } finally {
                reservation?.close()
            }
        }
    }
    private companion object {
        const val END_INTERVIEW = "endInterview/"
        const val NOTIFICATION_ID = 701
        const val POLL_EVERY_READS = 10
    }
    private fun stopInput() {
        synchronized(recorderLock) { runCatching { recorder?.stop() } }
    }

    private fun stopCaptureInput() {
        stopRequested?.countDown()
        stopInput()
    }

    override fun onDestroy() {
        retireNotificationOwner()
        runtime.stopMicrophone = null
        stopCaptureInput()
        if (Build.VERSION.SDK_INT >= 34) CallTrial.unbind()
        super.onDestroy()
    }
}

internal fun recordingNotificationTitle(recording: Boolean, silenced: Boolean, playingOut: Boolean): Int = when {
    !recording -> R.string.recording_notification_starting
    silenced -> R.string.recording_notification_mic_busy
    playingOut -> R.string.recording_notification_paused
    else -> R.string.recording_notification_title
}
