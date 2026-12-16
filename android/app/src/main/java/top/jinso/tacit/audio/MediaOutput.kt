package top.jinso.tacit.audio

import android.media.AudioAttributes
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.os.Build
import android.os.Handler

/** Callbacks only wake the microphone's next check. No app identity or playback data is retained. */
internal class MediaOutput(private val manager: AudioManager) : AudioManager.AudioPlaybackCallback() {
    @Volatile private var revision = 0L
    private var checked = 0L
    val changed get() = revision != checked

    override fun onPlaybackConfigChanged(configs: MutableList<AudioPlaybackConfiguration>) {
        if (configs.any { it.media() }) revision++
    }

    fun observe(handler: Handler) {
        // Polling also covers devices that do not deliver anonymous playback callbacks.
        runCatching { manager.registerAudioPlaybackCallback(this, handler) }
    }

    fun close() { runCatching { manager.unregisterAudioPlaybackCallback(this) } }

    fun playingOut(): Boolean {
        val event = revision
        val started = event != checked
        checked = event
        // A very short video can have ended already. Don't approve the unchecked interval.
        if (!runCatching { manager.isMusicActive }.getOrDefault(true)) return started
        val route = routes()
        val connected = if (route.isEmpty()) runCatching {
            manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
        }.getOrDefault(emptyList()) else emptyList()
        return AudioPolicy.speakerPlayback(true, connected, route)
    }

    private fun routes(): List<Int> {
        if (Build.VERSION.SDK_INT >= 31) {
            // A route can be redacted. A partial list of private outputs is insufficient if
            // another player has no visible route. An observed speaker always wins.
            val active = runCatching {
                manager.activePlaybackConfigurations.filter { it.media() }.map { it.audioDeviceInfo?.type }
            }.getOrNull().orEmpty()
            val known = active.filterNotNull()
            if (known.isNotEmpty() &&
                (known.size == active.size || AudioPolicy.speakerPlayback(true, emptyList(), known))) return known
        }
        if (Build.VERSION.SDK_INT >= 33) {
            // This is the expected media route, unlike the inventory of all connected devices.
            return runCatching { manager.getAudioDevicesForAttributes(media).map { it.type } }.getOrDefault(emptyList())
        }
        return emptyList()
    }

    private fun AudioPlaybackConfiguration.media() = when (audioAttributes.usage) {
        AudioAttributes.USAGE_MEDIA, AudioAttributes.USAGE_GAME, AudioAttributes.USAGE_UNKNOWN -> true
        else -> false
    }

    private companion object {
        val media = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build()
    }
}
