package top.jinso.tacit.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.IBinder
import android.os.Process
import android.util.Log
import androidx.annotation.RequiresApi
import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

private const val VOICE = AudioAttributes.USAGE_VOICE_COMMUNICATION
private val INT = Integer.TYPE

internal fun voiceFormat(input: Boolean) = AudioFormat.Builder().setSampleRate(SAMPLE_RATE)
    .setChannelMask(if (input) AudioFormat.CHANNEL_IN_MONO else AudioFormat.CHANNEL_OUT_MONO)
    .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build()

/** Only the authorized shell can try these platform APIs. Fail closed on OEM differences. */
@RequiresApi(34)
internal class VoicePlaybackTap(private val uid: Int) : Closeable {
    private val policyType = Class.forName("android.media.audiopolicy.AudioPolicy")
    private val mixType = Class.forName("android.media.audiopolicy.AudioMix")
    private val policy: Any
    private val mix: Any

    init {
        check(Process.myUid() == 2000)
        val rule = Class.forName("android.media.audiopolicy.AudioMixingRule")
        val rb = Class.forName(rule.name + "\$Builder")
        val rules = rb.getConstructor().newInstance()
        rb.getMethod("setTargetMixRole", INT).invoke(rules, 0) // MIX_ROLE_PLAYERS
        val add = rb.getMethod("addMixRule", INT, Any::class.java)
        val attributes = AudioAttributes.Builder().setUsage(VOICE).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
        add.invoke(rules, rule.getField("RULE_MATCH_ATTRIBUTE_USAGE").getInt(null), attributes)
        add.invoke(rules, rule.getField("RULE_MATCH_UID").getInt(null), uid)

        val mb = Class.forName(mixType.name + "\$Builder")
        val mixer = mb.getConstructor(rule).newInstance(rb.getMethod("build").invoke(rules))
        mb.getMethod("setFormat", AudioFormat::class.java).invoke(mixer, voiceFormat(input = false))
        // Preserve playback through the phone. Never fall back to redirecting the call away from the user.
        mb.getMethod("setRouteFlags", INT).invoke(mixer, mixType.getField("ROUTE_FLAG_LOOP_BACK_RENDER").getInt(null))
        mix = mb.getMethod("build").invoke(mixer)!!

        val pb = Class.forName(policyType.name + "\$Builder")
        val builder = pb.getConstructor(Context::class.java).newInstance(null as Context?)
        pb.getMethod("addMix", mixType).invoke(builder, mix)
        policy = pb.getMethod("build").invoke(builder)!!
        check(policyMethod("registerAudioPolicyStatic") == 0) { "Communication audio unavailable" }
    }

    private fun policyMethod(name: String): Any? = AudioManager::class.java.getDeclaredMethod(name, policyType)
        .apply { isAccessible = true }.invoke(null, policy)

    override fun close() { policyMethod("unregisterAudioPolicyAsyncStatic") }

    fun remote(): AudioRecord =
        policyType.getMethod("createAudioRecordSink", mixType).invoke(policy, mix) as AudioRecord
}

/** The mode edge can precede the caller's input by less than a single daily read.
 * Wake the worker, but leave both identity and consent checks on that thread.
 * Coalesce duplicate edges, keeping periodic checks on devices without callbacks.
 */
@RequiresApi(34)
internal class VoiceChanges : Closeable {
    private val changes = ArrayBlockingQueue<Unit>(1)
    private val listener = AudioManager.OnModeChangedListener { mode ->
        if (mode == AudioManager.MODE_IN_COMMUNICATION) changes.offer(Unit)
    }
    // The standalone shell worker doesn't have an application Context.
    private val manager = runCatching {
        AudioManager::class.java.getConstructor().newInstance().also {
            it.addOnModeChangedListener({ task -> task.run() }, listener)
        }
    }.onFailure { Log.w("TacitCallTrial", "Voice mode callback unavailable") }.getOrNull()

    fun await(timeout: Long) { changes.poll(timeout, TimeUnit.MILLISECONDS) }

    override fun close() {
        runCatching { manager?.removeOnModeChangedListener(listener) }
    }
}

/** Observe the call state without registering an audio mix or opening either input. */
@RequiresApi(34)
internal class CallMonitor(private val selected: Set<Int>) {
    private val serviceType = Class.forName("android.media.IAudioService")
    private val service: Any
    init {
        check(Process.myUid() == 2000)
        val binder = Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java)
            .invoke(null, Context.AUDIO_SERVICE)
        service = Class.forName("android.media.IAudioService\$Stub").getMethod("asInterface", IBinder::class.java)
            .invoke(null, binder)!!
    }

    private val recordUid = AudioRecordingConfiguration::class.java.getMethod("getClientUid")
    private val playerUid = AudioPlaybackConfiguration::class.java.getMethod("getClientUid")
    private val playerId = runCatching { AudioPlaybackConfiguration::class.java.getMethod("getPlayerInterfaceId") }.getOrNull()
    private val active = AudioPlaybackConfiguration::class.java.getMethod("isActive")
    private val players = serviceType.getMethod("getActivePlaybackConfigurations")
    private val recordings = serviceType.getMethod("getActiveRecordingConfigurations")
    private val mode = serviceType.getMethod("getMode")
    private var focus = runCatching { VoiceFocus(serviceType, service) }
        .onFailure { Log.w("TacitCallTrial", "Early voice focus unavailable") }.getOrNull()

    /** Read only the current request. Never request focus or change the caller's routing. */
    fun requestingVoice(): Int? = try {
        focus?.owner()?.takeIf { it in selected }
    } catch (_: ReflectiveOperationException) {
        // Avoid retrying a denied vendor API at every poll for the rest of this opt-in.
        focus = null
        Log.w("TacitCallTrial", "Early voice focus denied")
        null
    }

    /** A ringing player alone, a voice message, and a microphone held by a different app do not qualify. */
    fun signals(): CallSignals {
        val observation = CallObservation(selected)
        for (item in recordings.invoke(service) as List<*>) {
            val rec = item as AudioRecordingConfiguration
            if (rec.clientAudioSource in voiceSources) {
                observation.recording(recordUid.invoke(rec) as Int, rec.clientAudioSessionId, rec.isClientSilenced,
                    rec.clientAudioSource == MediaRecorder.AudioSource.VOICE_COMMUNICATION)
            }
        }
        for (item in players.invoke(service) as List<*>) {
            val player = item as AudioPlaybackConfiguration
            if (player.audioAttributes.usage != VOICE || active.invoke(player) != true) continue
            observation.voicePlayer(playerUid.invoke(player) as Int, runCatching { playerId?.invoke(player) as? Int }.getOrNull())
        }
        val current = mode.invoke(service)
        return observation.signals(current == AudioManager.MODE_IN_COMMUNICATION, current == AudioManager.MODE_IN_CALL)
    }

    private companion object {
        val voiceSources = setOf(MediaRecorder.AudioSource.VOICE_COMMUNICATION, MediaRecorder.AudioSource.MIC,
            MediaRecorder.AudioSource.DEFAULT, MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.UNPROCESSED, MediaRecorder.AudioSource.CAMCORDER, MediaRecorder.AudioSource.VOICE_PERFORMANCE)
    }
}

/** An incoming call can request transient voice focus several seconds before it
 * opens a player. Some OEMs do not expose the focus stack. This optional cue
 * can only release our daily input, never grant permission to record.
 */
private class VoiceFocus(type: Class<*>, private val service: Any) {
    private val stack = type.getMethod("getFocusStack")
    private val info = Class.forName("android.media.AudioFocusInfo")
    private val attributes = info.getMethod("getAttributes")
    private val gain = info.getMethod("getGainRequest")
    private val loss = info.getMethod("getLossReceived")
    private val uid = info.getMethod("getClientUid")

    fun owner(): Int? {
        val top = (stack.invoke(service) as? List<*>)?.lastOrNull() ?: return null
        if (!info.isInstance(top)) return null
        val audio = attributes.invoke(top) as? AudioAttributes ?: return null
        if (audio.usage != VOICE || audio.contentType != AudioAttributes.CONTENT_TYPE_SPEECH ||
            gain.invoke(top) != AudioManager.AUDIOFOCUS_GAIN_TRANSIENT || loss.invoke(top) != 0) return null
        return uid.invoke(top) as? Int
    }
}
