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
import java.util.UUID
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
    @Volatile private var running = false
    private val recorderLock = Any()
    private var recorder: AudioRecord? = null
    internal val microphoneHandoff = if (Build.VERSION.SDK_INT >= 34) MicrophoneHandoff(
        stopRead = ::stopInput,
        callerStillRecording = {
            // An app can leave communication mode set after hanging up. Don't
            // let a stale mode alone block daily recording indefinitely.
            runCatching {
                val audio = getSystemService(AudioManager::class.java)
                audio.mode == AudioManager.MODE_IN_COMMUNICATION && audio.activeRecordingConfigurations.isNotEmpty()
            }.getOrDefault(false)
        },
    ) else null
    private val stopRequested = CountDownLatch(1)
    // A queued update must not repost the notification after the capture thread removes it.
    private val notificationLock = Any()
    private var notificationTitle = R.string.recording_notification_starting
    override fun onCreate() {
        super.onCreate()
        runtime = AudioRuntime.get(this)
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
        if (intent?.action == "stop") {
            runtime.app.recentOperations.record(DiagnosticButton.CAPTURE_PAUSE)
            AudioController(this).stop()
            stopSelf()
            return START_NOT_STICKY
        }
        val token = if (intent == null) resumeAfterRestart() else intent.getLongExtra("generation", -1)
        runtime.app.captureState.microphoneChanged()
        if (!runtime.requested || token != runtime.generation || !runtime.allowed() ||
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            stopSelf(); return START_NOT_STICKY
        }
        if (running) return START_STICKY
        try {
            notificationTitle = R.string.recording_notification_starting
            val notification = recordingNotification(notificationTitle)
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else startForeground(NOTIFICATION_ID, notification)
            running = true
            Thread({ capture(token) }, "tacit-microphone").start()
        } catch (e: Exception) {
            runtime.requested = false
            // A refused background restart is not the user's failure: opening Tacit resumes without a message.
            if (intent != null) runtime.report(R.string.recording_start_failed)
            stopSelf(); return START_NOT_STICKY
        }
        return START_STICKY
    }

    /** The OS restarted this sticky service after the process died; pick up again only if the user still wants it. */
    private fun resumeAfterRestart(): Long = synchronized(runtime.control) {
        if (!runtime.app.prefs.audioCaptureWanted || !runtime.allowed() ||
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return -1
        if (!runtime.requested) { runtime.requested = true; runtime.generation++ }
        runtime.generation
    }
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        updateNotification(force = true)
    }

    private fun updateNotification(force: Boolean = false): Unit = synchronized(notificationLock) {
        if (!running || !runtime.requested) return@synchronized
        val title = recordingNotificationTitle(runtime.recording, runtime.silenced, runtime.playingOut)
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
            .setContentText(strings.text(R.string.recording_notification_body))
            .setContentIntent(open)
            .setSmallIcon(R.drawable.ic_stat_tacit)
            .setOngoing(true).setOnlyAlertOnce(true).setCategory(Notification.CATEGORY_SERVICE)
        if (!CallTrial.addControls(this, builder, stop)) {
            builder.addAction(Notification.Action.Builder(null, strings.text(R.string.stop), stop).build())
        }
        return builder.build()
    }

    private fun microphoneGranted() =
        checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun captureWanted(token: Long) = running && runtime.requested && token == runtime.generation

    private fun capture(token: Long) {
        try {
            captureWithMicrophoneRecovery(
                shouldCapture = { captureWanted(token) && runtime.allowed() && microphoneGranted() },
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
                waitForRetry = { stopRequested.await(it, TimeUnit.MILLISECONDS) },
                handoff = microphoneHandoff,
            ) { onSamples -> captureAttempt(token, onSamples) }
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
            running = false
            synchronized(notificationLock) { stopForeground(STOP_FOREGROUND_REMOVE) }
            synchronized(runtime.control) {
                runtime.silenced = false
                runtime.playingOut = false
                runtime.processingProblem = null
                if (token == runtime.generation) runtime.requested = false
                runtime.recording = false
                stopSelf()
            }
            runtime.requestRelisten()
        }
    }

    private fun captureAttempt(token: Long, onSamples: () -> Unit) {
        var input: AudioRecord? = null
        var callback: AudioManager.AudioRecordingCallback? = null
        val observed = RecordingObservations { runtime.app.recentOperations.record(it) }
        val silence = CaptureSilenceGate(observed::silenced)
        val segment = ShortArray(SAMPLE_RATE * AUDIO_CLIP_SECONDS)
        val block = ShortArray(1600)
        var used = 0; var start = System.currentTimeMillis()
        var needsTimestamp = true
        var captureRun: String? = null
        var firstFrame = 0L
        var hasPreviousFull = false
        var started = false
        var samplesRead = 0
        var lastRevision = silence.revision
        try {
            val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(minimum > 0)
            val builder = AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.MIC)
                .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(maxOf(minimum * 2, SAMPLE_RATE))
            if (Build.VERSION.SDK_INT >= 30) builder.setPrivacySensitive(false)
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return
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
                if (!captureWanted(token) || microphoneHandoff?.yieldDaily == true) return
                recorder = input
                input.startRecording()
                check(input.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            }
            started = true
            synchronized(runtime.control) {
                // A stop/pause may race the native start. Only a still-wanted, successful start persists intent.
                if (!captureWanted(token) || !runtime.allowed() || !microphoneGranted()) return
                if (!runtime.recording) {
                    runtime.app.prefs.audioCaptureWanted = true
                    runtime.app.captureState.sourceChanged()
                }
                runtime.message = null
                silence.observeCurrent {
                    runtime.silenced = it
                    observed.started(it)
                }
                runtime.recording = true
            }
            mainExecutor.execute { updateNotification(); clearRecordingResume(this) }
            runtime.schedule()
            lastRevision = silence.revision
            // The registered callback reports silencing as it happens. Polling the configuration is a
            // cross-process call, so it and the preference-backed permission check run about once a second.
            var reads = 0
            while (captureWanted(token) && microphoneHandoff?.yieldDaily != true) {
                val poll = reads++ % POLL_EVERY_READS == 0
                if (poll) {
                    runtime.app.captureState.microphoneChanged(poll = true)
                    if (!runtime.allowed() || !microphoneGranted()) break
                    if (Build.VERSION.SDK_INT >= 29) input.activeRecordingConfiguration?.let { silence.update(it.isClientSilenced) }
                    // Listing outputs is a heavy audioserver call; only pay for it while something is playing.
                    val music = audioManager.isMusicActive
                    val playing = music && AudioPolicy.speakerPlayback(true,
                        audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type })
                    if (playing != runtime.playingOut) {
                        runtime.playingOut = playing
                        runtime.changed()
                        mainExecutor.execute { updateNotification() }
                    }
                }
                val n = readMicrophone(
                    hasPermission = ::microphoneGranted,
                    onFailure = { if (microphoneHandoff?.yieldDaily != true) observed.readFailed(it, captureWanted(token)) },
                ) {
                    input.read(block, 0, minOf(block.size, segment.size - used), AudioRecord.READ_BLOCKING)
                }
                // Do not mix the block that straddled a request into the preceding daily clip.
                if (microphoneHandoff?.yieldDaily == true) break
                // A dying AudioRecord may return a final block before ERROR_DEAD_OBJECT. Reset the retry delay
                // after one second of successful reads, including valid system-silenced reads.
                if (samplesRead < SAMPLE_RATE) {
                    samplesRead += n
                    if (samplesRead >= SAMPLE_RATE) onSamples()
                }
                if (silence.drop(lastRevision) || CallTrial.receiving) {
                    block.fill(0); segment.fill(0); used = 0; needsTimestamp = true
                    if (runtime.silenced != silence.silenced) {
                        runtime.silenced = silence.silenced
                        runtime.changed()
                        mainExecutor.execute { updateNotification() }
                    }
                    lastRevision = silence.revision
                    continue
                }
                if (n == 0) continue
                if (runtime.playingOut) {
                    // Drop what the speaker played; the next kept audio starts a fresh segment.
                    block.fill(0); segment.fill(0); used = 0; needsTimestamp = true
                    continue
                }
                if (!needsTimestamp && runtime.isForgotten(start, System.currentTimeMillis())) {
                    // The user just deleted this period; what is still in memory belongs to it.
                    block.fill(0); segment.fill(0); used = 0; needsTimestamp = true
                    continue
                }
                if (needsTimestamp) {
                    start = System.currentTimeMillis() - n * 1000L / SAMPLE_RATE
                    firstFrame = 0L
                    captureRun = UUID.randomUUID().toString()
                    synchronized(runtime.control) { runtime.activeCaptureRun = captureRun }
                    hasPreviousFull = false
                    needsTimestamp = false
                }
                block.copyInto(segment, used, 0, n); used += n; block.fill(0)
                if (used == segment.size) {
                    runtime.captured(segment, start, token, checkNotNull(captureRun), firstFrame = firstFrame)
                    firstFrame += segment.size
                    hasPreviousFull = true
                    start += segment.size * 1000L / SAMPLE_RATE
                    segment.fill(0); used = 0
                }
            }
            // Explicit stop retains the last segment; pause/revocation discards it.
        } catch (error: Exception) {
            if (!started) throw MicrophoneOpenFailed(error)
            throw error
        } finally {
            if (Build.VERSION.SDK_INT >= 29) callback?.let { cb -> runCatching { input?.unregisterAudioRecordingCallback(cb) } }
            synchronized(recorderLock) {
                recorder = null
                runCatching { input?.stop() }
                runCatching { input?.release() }
            }
            observed.transition(RecordingObservation.STOPPED)
            runtime.app.captureState.microphoneChanged()
            // A very short tail can finish speech from the preceding file. The VAD still
            // discards it when it is isolated.
            if (microphoneGranted() && !CallTrial.receiving && !silence.drop(lastRevision) && used > 0 &&
                (used >= MIN_VOICE_SAMPLES || hasPreviousFull)) {
                val tail = segment.copyOf(used)
                try {
                    runtime.captured(tail, start, token, checkNotNull(captureRun), final = true, firstFrame = firstFrame)
                } catch (_: Exception) {
                    runtime.report(R.string.recording_tail_failed)
                } finally { tail.fill(0) }
            }
            captureRun?.let(runtime::captureFinished)
            segment.fill(0); block.fill(0)
        }
    }
    private companion object {
        const val NOTIFICATION_ID = 701
        const val POLL_EVERY_READS = 10
    }
    private fun stopInput() {
        synchronized(recorderLock) { runCatching { recorder?.stop() } }
    }

    override fun onDestroy() {
        running = false
        if (Build.VERSION.SDK_INT >= 34) CallTrial.unbind()
        stopRequested.countDown()
        stopInput()
        super.onDestroy()
    }
}

internal fun recordingNotificationTitle(recording: Boolean, silenced: Boolean, playingOut: Boolean): Int = when {
    !recording -> R.string.recording_notification_starting
    silenced -> R.string.recording_notification_mic_busy
    playingOut -> R.string.recording_notification_paused
    else -> R.string.recording_notification_title
}
