package top.jinso.tacit.audio

import android.annotation.SuppressLint
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import androidx.annotation.RequiresApi
import java.io.Closeable
import java.io.DataOutputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.system.exitProcess

/** Runs only while the opted-in foreground recorder acknowledges the local pipe. */
internal object CallTrialShell {
    @JvmStatic fun main(args: Array<String>) {
        require(args.contentEquals(arrayOf("--call-session")) && Process.myUid() == 2000)
        if (Build.VERSION.SDK_INT < 34) error("Android 14 or newer is required")
        @Suppress("DEPRECATION")
        Looper.prepareMainLooper()
        val result = try {
            connectRecorder { socket, selected ->
                val monitor = CallMonitor(selected)
                if (awaitTrialConsent(socket)) VoiceChanges().use { watch(socket, monitor, it) }
            }
            0
        } catch (e: Exception) {
            System.err.println("Tacit call trial ended: " + e.javaClass.simpleName)
            1
        }
        exitProcess(result)
    }

    @RequiresApi(34)
    private fun watch(socket: TrialPipe, monitor: CallMonitor, changes: VoiceChanges) {
        val output = socket.outputStream
        val gate = CallGate()
        while (true) {
            val signal = monitor.signals()
            // The next caller can request focus while the previous player is still
            // winding down. Check only while waiting, never as part of connected().
            val pending = if (signal.conflictingVoice) null else monitor.requestingVoice()
            val now = SystemClock.elapsedRealtime()
            var session = gate.start(signal, now, pending)
            val offer = gate.listenOffer
            if (offer != null) {
                output.offerListening(offer)
                when (socket.inputStream.read()) {
                    BEGIN -> session = gate.acceptListening(offer, monitor.signals(), SystemClock.elapsedRealtime())
                    WAITING -> Unit
                    else -> error("Invalid listen response")
                }
                if (session == null) {
                    Thread.sleep(100)
                    continue
                }
            }
            if (session == null) {
                val uid = gate.yieldTo
                if (uid == null) output.write(WAITING) else output.prepareCall(uid)
                // Never let a callback double-count one observation as a stable call.
                if (uid == null) changes.await(if (signal.idle) 400L else 100L)
                else Thread.sleep(100L)
                continue
            }
            output.beginCall(session.uid)
            check(socket.inputStream.read() == BEGIN)
            val stream = CallStream(session, signal.playerId, gate, output, monitor::signals, SystemClock::elapsedRealtime)
            var tap: VoicePlaybackTap? = null
            try {
                stream.run { listening, packets, active ->
                    val playback = tap ?: VoicePlaybackTap(session.uid).also { tap = it }
                    if (active()) record(playback, active, packets, listening, stream::yieldMicrophone)
                }
            } finally {
                tap?.close()
            }
        }
    }

    @RequiresApi(34)
    @SuppressLint("MissingPermission") // Only reached from the authorized shell. Tacit also checks its own grant.
    private fun record(tap: VoicePlaybackTap, connected: () -> Boolean, output: OutputStream,
        listening: Boolean, blocked: () -> Unit) {
        val remote = tap.remote()
        try {
            if (!connected()) return
            try { remote.startRecording() } catch (_: IllegalStateException) { throw PlaybackLost() }
            if (!connected()) return
            if (remote.recordingState != AudioRecord.RECORDSTATE_RECORDING) throw PlaybackLost()
            // A busy input must never make us retry against the caller. The
            // app-specific playback tap can still deliver the other side.
            var local = if (listening) null else try {
                AudioRecord.Builder().setAudioSource(MediaRecorder.AudioSource.MIC)
                    .setAudioFormat(voiceFormat(input = true)).setPrivacySensitive(false)
                    .setBufferSizeInBytes(SAMPLE_RATE).build()
            } catch (_: UnsupportedOperationException) { blocked(); null }
            fun giveBack() {
                local?.release()
                local = null
                blocked()
            }
            try {
                if (!connected()) return
                local?.let { mic ->
                    try {
                        mic.startRecording()
                        if (mic.recordingState != AudioRecord.RECORDSTATE_RECORDING) giveBack()
                    } catch (_: IllegalStateException) { giveBack() }
                }
                VoiceFrames(output, listening = local == null).use { frames ->
                    var checkAt = 0L
                    val dropInput = ::giveBack
                    while (true) {
                        val now = SystemClock.elapsedRealtime()
                        if (now >= checkAt) {
                            if (!connected()) break
                            if (local?.activeRecordingConfiguration?.isClientSilenced == true) giveBack()
                            checkAt = now + 50
                        }
                        if (!frames.pump(local, remote, now, dropInput)) Thread.sleep(5)
                    }
                }
            } finally { local?.release() }
        } finally { remote.release() }
    }
}

internal fun OutputStream.offerListening(offer: ListenOffer) {
    write(OFFER)
    DataOutputStream(this).apply { writeInt(offer.uid); writeInt(offer.playerId) }
}

internal fun OutputStream.prepareCall(uid: Int) {
    write(PREPARE)
    DataOutputStream(this).writeInt(uid)
}

// The app checks the UID against its frozen selection before acknowledging each call.
internal fun OutputStream.beginCall(uid: Int) {
    write(BEGIN)
    DataOutputStream(this).writeInt(uid)
}

// A dead app or missing acknowledgment ends the worker before it can open either input.
internal const val STANDBY = 4
internal fun awaitTrialConsent(socket: TrialPipe): Boolean {
    socket.outputStream.write(STANDBY)
    return socket.inputStream.read() == BEGIN
}

private const val STALL_MS = 1_500L

/** Nonblocking reads let us drop the local microphone promptly on silence or hangup. */
internal class VoiceFrames(
    private val output: OutputStream,
    start: Long = SystemClock.elapsedRealtime(),
    listening: Boolean = false,
) : Closeable {
    private val samples = ShortArray(CALL_FRAME * 2)
    private val packet = ByteArray(1 + CALL_BYTES).apply { this[0] = (if (listening) LISTEN_SAMPLES else SAMPLES).toByte() }
    private val payload = ByteBuffer.wrap(packet, 1, CALL_BYTES).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
    private var near = 0
    private var far = 0
    private var lastNear = start
    private var lastFar = start
    private var readySince: Long? = null
    private var incomplete = 0
    var sent = 0
        private set

    override fun close() {
        // A hangup or read error can leave one lane with a partial frame.
        samples.fill(0)
        packet.fill(0)
    }

    fun pump(local: AudioRecord?, remote: AudioRecord, now: Long, giveBack: () -> Unit = {}): Boolean =
        pump(now, local != null, giveBack) { mic, buffer, offset, length ->
            val input = if (mic) checkNotNull(local) else remote
            input.read(buffer, offset, length, AudioRecord.READ_NON_BLOCKING)
        }

    /** A route change can starve just one input. Give the slower input one
     * frame to catch up, then preserve the healthy one at its original time.
     * Never recycle audio from a previous frame into a gap. */
    internal inline fun pump(
        now: Long, hasMic: Boolean, giveBack: () -> Unit,
        read: (mic: Boolean, samples: ShortArray, offset: Int, length: Int) -> Int,
    ): Boolean {
        if (far < CALL_FRAME) {
            val n = try {
                read(false, samples, CALL_FRAME + far, CALL_FRAME - far)
            } catch (_: IllegalStateException) {
                throw PlaybackLost()
            }
            if (n < 0) throw PlaybackLost()
            if (n > 0) lastFar = now
            far += n
        }
        if (now - lastFar >= STALL_MS) throw PlaybackLost()
        var mic = hasMic
        if (mic && near < CALL_FRAME) {
            val n = try {
                read(true, samples, near, CALL_FRAME - near)
            } catch (_: IllegalStateException) {
                AudioRecord.ERROR_INVALID_OPERATION
            }
            if (n > 0) {
                lastNear = now
                near += n
            } else if (n < 0 || now - lastNear >= STALL_MS) {
                giveBack()
                mic = false
            }
        }
        if (!mic) {
            samples.fill(0, 0, CALL_FRAME)
            near = 0
            if (far < CALL_FRAME) return false
        } else if (near < CALL_FRAME || far < CALL_FRAME) {
            if (near < CALL_FRAME && far < CALL_FRAME) return false
            val since = readySince ?: now.also { readySince = it }
            if (now - since < 20) return false
        }
        readySince = null
        // A short read on one lane can recover without killing AudioRecord. Count
        // missing frames, not silence: even a completely quiet input supplies PCM.
        if (mic && (near < CALL_FRAME || far < CALL_FRAME)) {
            if (++incomplete == 10) output.write(INPUT_LOST)
        } else incomplete = 0
        payload.rewind()
        payload.put(samples)
        try { output.write(packet) } finally {
            samples.fill(0)
            packet.fill(0, 1)
        }
        near = 0
        far = 0
        sent++
        return true
    }
}
