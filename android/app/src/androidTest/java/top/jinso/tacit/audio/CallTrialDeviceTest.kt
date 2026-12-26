package top.jinso.tacit.audio

import android.content.ContextWrapper
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.MainActivity
import java.io.File
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import kotlin.system.exitProcess

private const val NEAR = 525
private const val FAR = 875

private fun tone(hz: Int): AudioTrack {
    val data = ShortArray(SAMPLE_RATE) { (400 * sin(2 * PI * hz * it / SAMPLE_RATE)).toInt().toShort() }
    return AudioTrack.Builder().setAudioAttributes(AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setAudioFormat(voiceFormat(false)).setBufferSizeInBytes(data.size * 2)
        .setTransferMode(AudioTrack.MODE_STATIC).build().apply {
            check(write(data, 0, data.size) == data.size)
        }
}

/** Test APK only. Two generated voice players under distinct UIDs. Never opens a microphone. */
object SyntheticCallSender {
    @JvmStatic fun main(args: Array<String>) {
        check(Build.HARDWARE == "ranchu" && Process.myUid() == 2000)
        if (Build.VERSION.SDK_INT < 34) error("Android 14 or newer is required")
        @Suppress("DEPRECATION")
        Looper.prepareMainLooper()
        try {
            connectRecorder { client, selected ->
                val appUid = selected.single { it != Process.myUid() }
                check(Process.myUid() in selected)
                println("READY")
                val out = client.outputStream
                check(awaitTrialConsent(client)) { "Recorder did not accept the pipe" }
                val monitor = CallMonitor(selected)
                repeat(2) { index ->
                    out.write(WAITING)
                    val state = monitor.signals()
                    check(state.idle) { "Synthetic player still active before call ${index + 1}: $state" }
                    out.beginCall(if (index == 0) appUid else Process.myUid())
                    check(client.inputStream.read() == BEGIN) { "Recorder did not acknowledge BEGIN" }
                    VoicePlaybackTap(Process.myUid()).use { a ->
                        VoicePlaybackTap(appUid).use { b ->
                            val left = a.remote()
                            val right = b.remote()
                            val near = tone(NEAR)
                            try {
                                left.startRecording()
                                right.startRecording()
                                VoiceFrames(out).use { frames ->
                                    near.play()
                                    val count = if (index == 0) 1_540 else 60
                                    var farStarted = false
                                    var firstPlayer: Int? = null
                                    while (frames.sent < count) {
                                        if (frames.sent in 15..35) {
                                            val playing = monitor.signals()
                                            check(playing.player == Process.myUid() && !playing.conflictingVoice)
                                            val id = checkNotNull(playing.playerId) { "No voice player identifier" }
                                            check(firstPlayer == null || firstPlayer == id)
                                            firstPlayer = id
                                        }
                                        if (!farStarted && frames.sent >= 1_462) {
                                            println("FAR")
                                            farStarted = true
                                        }
                                        if (!frames.pump(left, right, SystemClock.elapsedRealtime())) Thread.sleep(5)
                                    }
                                    checkNotNull(firstPlayer)
                                    if (farStarted) println("HANGUP")
                                }
                            } finally {
                                near.release()
                                right.release()
                                left.release()
                            }
                        }
                    }
                    out.write(END)
                    if (index == 0) Thread.sleep(600)
                }
            }
            println("DONE")
        } catch (e: Throwable) {
            e.printStackTrace(System.out)
        }
        exitProcess(0)
    }
}

/** Emulator test APK only. Report eligibility without listing other focus owners. */
object SyntheticVoiceFocus {
    @JvmStatic fun main(args: Array<String>) {
        check(Build.HARDWARE == "ranchu" && Process.myUid() == 2000 && Build.VERSION.SDK_INT >= 34)
        @Suppress("DEPRECATION")
        Looper.prepareMainLooper()
        val uid = args.single().toInt()
        val monitor = CallMonitor(setOf(uid))
        check(monitor.signals().idle)
        check(CallMonitor(emptySet()).requestingVoice() == null)
        println(if (monitor.requestingVoice() == uid) "prepare" else "idle")
        kotlin.system.exitProcess(0)
    }
}

@RunWith(AndroidJUnit4::class)
class CallTrialDeviceTest {
    @Test fun onlyTransientVoiceFocusCanPrepareTheMicBeforePlayback() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        if (InstrumentationRegistry.getArguments().getString("class")?.substringBefore('#') != javaClass.name) return
        check(Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT >= 34)
        val base = instrumentation.targetContext
        val paths = base.applicationInfo.sourceDir + ":" + instrumentation.context.applicationInfo.sourceDir
        val cmd = "env CLASSPATH=$paths timeout 6 app_process /system/bin ${SyntheticVoiceFocus::class.java.name} ${Process.myUid()}"
        fun observation() = ParcelFileDescriptor.AutoCloseInputStream(
            instrumentation.uiAutomation.executeShellCommand(cmd)).bufferedReader().use { it.readText().trim() }
        val audio = base.getSystemService(AudioManager::class.java)
        ActivityScenario.launch(MainActivity::class.java).use {
            fun checkRequest(usage: Int, gain: Int, expected: String, content: Int = AudioAttributes.CONTENT_TYPE_SPEECH) {
                val request = AudioFocusRequest.Builder(gain).setAudioAttributes(AudioAttributes.Builder()
                    .setUsage(usage).setContentType(content).build())
                    .setOnAudioFocusChangeListener { }.build()
                try {
                    assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, audio.requestAudioFocus(request))
                    assertEquals(expected, observation())
                } finally {
                    audio.abandonAudioFocusRequest(request)
                }
            }
            checkRequest(AudioAttributes.USAGE_MEDIA, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT, "idle")
            checkRequest(AudioAttributes.USAGE_VOICE_COMMUNICATION, AudioManager.AUDIOFOCUS_GAIN, "idle")
            checkRequest(AudioAttributes.USAGE_VOICE_COMMUNICATION, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT,
                "idle", AudioAttributes.CONTENT_TYPE_MUSIC)
            checkRequest(AudioAttributes.USAGE_VOICE_COMMUNICATION, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT, "prepare")
            assertEquals("idle", observation())
        }
    }

    @Test fun oneOptInSavesTwoSyntheticCallsAsSeparateEncryptedConversations() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        if (InstrumentationRegistry.getArguments().getString("class") != javaClass.name) return
        check(Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT >= 34)
        val base = instrumentation.targetContext
        val nonce = UUID.randomUUID().toString()
        val folder = File(base.noBackupFilesDir, "synthetic-$nonce")
        val isolated = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = folder.apply { mkdirs() }
        }
        val store = EncryptedAudioStore(isolated)
        val paths = base.applicationInfo.sourceDir + ":" + instrumentation.context.applicationInfo.sourceDir
        val command = "env CLASSPATH=$paths timeout 48 app_process /system/bin ${SyntheticCallSender::class.java.name}"
        val sockets = ArrayBlockingQueue<ParcelFileDescriptor>(1)
        check(CallTrialProvider.accept == null)
        val sources = listOf(CallApp("test.call", Process.myUid(), "Voice", 1L),
            CallApp("test.meeting", 2000, "Meeting", 1L))
        CallTrialProvider.accept = { if (sockets.offer(it)) sources.map { app -> app.uid }.toIntArray() else null }
        val pipe = instrumentation.uiAutomation.executeShellCommand(command)
        val runs = mutableListOf<CallRun>()
        val far = tone(FAR)
        try {
            ParcelFileDescriptor.AutoCloseInputStream(pipe).bufferedReader().use { output ->
                val state = output.readLine()
                if (state != "READY") fail("Trial setup: $state " + output.readText().take(900))
                val caller = kotlin.concurrent.thread {
                    if (output.readLine() == "FAR") {
                        far.play()
                        // A static track still reports itself active when its last sample has played.
                        if (output.readLine() == "HANGUP") far.stop()
                    }
                }
                val stages = mutableListOf<TrialStage>()
                val takeover = mutableListOf<Boolean>()
                val finished = mutableListOf<String>()
                val levels = mutableListOf<CallLevels>()
                val window = TrialWindow()
                val owner = Any()
                val attempt = window.begin(owner, apps = sources) {}!!
                check(window.arm(attempt))
                check(window.claim(owner) === attempt)
                try {
                    val changed = {
                        stages.add(window.state.value)
                        takeover.add(CallTrial.receiving)
                        if (window.state.value == TrialStage.Waiting) {
                            window.lastCall.value?.let { levels.add(it) }
                            if (levels.size == 2) window.cancel(owner)
                        }
                    }
                    CallTrial.receive(checkNotNull(sockets.poll(3, TimeUnit.SECONDS)),
                        window, attempt, { true }, { true }, changed, begin = { runs.add(it) },
                        save = { run, data, frame, _ ->
                            store.add(data, run.time(frame), captureRun = run.id,
                                firstFrame = frame, call = run)
                        }, finish = { finished.add(it) }, report = store::saveCallOutcome)
                } catch (e: Exception) {
                    caller.join()
                    throw AssertionError(output.readText().take(900), e)
                } finally {
                    window.cancel()
                }
                caller.join()
                assertEquals(listOf(TrialStage.Waiting, TrialStage.Recording, TrialStage.Waiting,
                    TrialStage.Recording, TrialStage.Waiting, TrialStage.Idle), stages)
                assertEquals(listOf(false, true, false, true, false, false), takeover)
                assertEquals(listOf(CallLevels.Both, CallLevels.MicrophoneOnly), levels)
                assertEquals(2, runs.map { it.id }.distinct().size)
                assertEquals(sources, runs.map { it.app })
                assertEquals(runs.map { it.id }, finished)
                assertEquals("DONE", output.readLine())
            }
            val fresh = EncryptedAudioStore(isolated)
            val clips = fresh.clips().sortedBy { it.getLong("start") }
            assertEquals(3, clips.size)
            val (one, two, three) = clips
            assertTrue(continuousAudio(one, two))
            assertFalse(continuousAudio(two, three))
            assertEquals(listOf(runs[0].id, runs[0].id, runs[1].id), clips.map { it.getString("captureRun") })
            assertEquals(listOf(0L, SAMPLE_RATE * 30L, 0L), clips.map { it.getLong("cutFirst") })
            assertEquals(runs[0].meeting, one.getString("meeting"))
            assertEquals(runs[1].meeting, three.getString("meeting"))
            assertTrue(clips.all { it.automaticCall() })
            assertNull(one.callWarning())
            assertNull(two.callWarning())
            assertEquals(CallAudioWarning.NoPlayback, three.callWarning())
            assertEquals(listOf("test.call", "test.call", "test.meeting"),
                clips.map { it.getString("meeting").substringBefore('/') })
            assertEquals(runs[1].start, three.getLong("start"))
            assertEquals(CALL_FRAME * 60, three.getInt("samples"))
            assertTrue(fresh.versionOf(three.audioClipId() + ".pcm.enc") in 2..PackedPcm.ARCHIVE)
            assertTrue(power(fresh.pcm(three.audioClipId()).toList(), NEAR) > 0.00001)
            assertEquals(SAMPLE_RATE * 30, one.getInt("samples"))
            assertEquals(CALL_FRAME * 40, two.getInt("samples"))
            val head = fresh.pcm(one.audioClipId())
            val tail = fresh.pcm(two.audioClipId())
            assertTrue(fresh.versionOf(one.audioClipId() + ".pcm.enc") in 2..PackedPcm.ARCHIVE)
            assertTrue(fresh.versionOf(two.audioClipId() + ".pcm.enc") in 2..PackedPcm.ARCHIVE)
            val powers = listOf(power(head.take(SAMPLE_RATE * 2), NEAR),
                power(head.takeLast(SAMPLE_RATE), FAR), power(tail.toList(), FAR))
            assertTrue("Signal power near, far before and after cut = $powers", powers.all { it > 0.00001 })
            // Adjacent microphone clips must not be folded into either end of the call.
            fresh.add(ShortArray(SAMPLE_RATE), runs.first().start - 1_000, captureRun = "before")
            fresh.add(ShortArray(SAMPLE_RATE), runs.last().start + 1_200, captureRun = "after")
            val ledger = AudioLedger(fresh)
            val conversations = fresh.clips().sortedBy { it.getLong("start") }.map { clip ->
                clip.put("analyzed", true)
                ledger.attach(clip).getString("id")
            }
            assertEquals(4, conversations.distinct().size)
            assertEquals(conversations[1], conversations[2])
        } finally {
            CallTrialProvider.accept = null
            sockets.poll()?.close()
            far.release()
            folder.deleteRecursively()
        }
    }

    private fun power(pcm: List<Float>, hz: Int): Double = pcm.chunked(CALL_FRAME).maxOf { frame ->
        var re = 0.0
        var im = 0.0
        frame.forEachIndexed { i, v ->
            val angle = 2 * PI * hz * i / SAMPLE_RATE
            re += v * cos(angle)
            im += v * sin(angle)
        }
        (re * re + im * im) / (CALL_FRAME * CALL_FRAME)
    }
}
