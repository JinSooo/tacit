package top.jinso.tacit.data

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.util.UUID
import top.jinso.tacit.audio.fsyncDirectory

internal const val DEFAULT_AUDIO_RETENTION_DAYS = 7
internal const val MAX_AUDIO_RETENTION_DAYS = 365

internal enum class DisplayMode(val dark: Boolean?) {
    SYSTEM(null), LIGHT(false), DARK(true);

    companion object {
        fun initial(saved: String?, existing: Boolean): DisplayMode =
            if (saved == null && !existing) LIGHT else entries.find { it.name.equals(saved, true) } ?: SYSTEM
    }
}
internal enum class ThemeAccent { ULTRAMARINE, JADE, BLUE, PLUM }
internal data class Appearance(val mode: DisplayMode, val accent: ThemeAccent)

class Preferences(context: Context) {
    private val prefs = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    internal companion object { const val FILE = "settings" }

    internal val editHints = EditHints(
        read = { prefs.getInt(it, 0) },
        write = { key, value -> prefs.edit().putInt(key, value).apply() },
    )

    private val appearanceState = MutableStateFlow(Appearance(
        DisplayMode.initial(prefs.getString("appearance.mode", null), existing = true),
        // An explicit preference (including jade) survives a change of the default palette.
        ThemeAccent.entries.find { it.name.equals(prefs.getString("appearance.accent", null), true) } ?: ThemeAccent.ULTRAMARINE,
    ))
    internal val appearance = appearanceState.asStateFlow()

    internal fun setDisplayMode(mode: DisplayMode) {
        prefs.edit().putString("appearance.mode", mode.name.lowercase()).apply()
        appearanceState.update { it.copy(mode = mode) }
    }

    internal var hubLanguage: String?
        get() = prefs.getString("hub_language", null)
        set(value) { prefs.edit().putString("hub_language", value).apply() }

    val device: String = prefs.getString("device", null) ?: ("android-" + UUID.randomUUID()).also { prefs.edit().putString("device", it).commit() }
    fun enabled(source: String): Boolean = prefs.getBoolean("enabled.$source", false)
    internal val recordingIntent = RecordingIntent(
        readWanted = { prefs.getBoolean("audioCaptureWanted", false) },
        writeWanted = { prefs.edit().putBoolean("audioCaptureWanted", it).commit() },
        directory = { context.noBackupFilesDir },
        syncDirectory = ::fsyncDirectory,
    )
    /** Whether the user requested ongoing microphone capture before a restart. */
    var audioCaptureWanted: Boolean
        get() = recordingIntent.wanted
        set(value) {
            if (value) check(recordingIntent.start()) { "无法保存录音意图" }
            else recordingIntent.stop {}
        }
    internal var microphonePermissionKnown: Boolean
        get() = prefs.getBoolean("microphonePermissionKnown", false)
        set(value) { prefs.edit().putBoolean("microphonePermissionKnown", value).apply() }
    fun setEnabled(source: String, value: Boolean) { prefs.edit().putBoolean("enabled.$source", value).commit() }
    /** This phone's own automatic expiry of original audio; 0 keeps it forever. */
    var retentionDays: Int get() = prefs.getInt("retention", DEFAULT_AUDIO_RETENTION_DAYS)
        set(value) { check(prefs.edit().putInt("retention", value.coerceIn(0, MAX_AUDIO_RETENTION_DAYS)).commit()) { "无法保存录音保留期" } }
    /** Read by the explicit interview dialog only. Never by a service restart or backfill. */
    internal var keepFutureInterviews: Boolean
        get() = prefs.getBoolean("audio.keepFutureInterviews", false)
        set(value) {
            if (!prefs.edit().putBoolean("audio.keepFutureInterviews", value).commit()) {
                // A failed commit may still have changed SharedPreferences in memory. Fail closed.
                prefs.edit().putBoolean("audio.keepFutureInterviews", false).commit()
                error("Unable to save interview preference")
            }
        }
    /** Completed upgrade steps from computer-following audio settings (see audio/LocalAudio.kt). */
    internal var localAudioVersion: Int get() = prefs.getInt("audio.localVersion", 0)
        set(value) { check(prefs.edit().putInt("audio.localVersion", value).commit()) { "无法保存录音迁移状态" } }

    /** 旧版本的暂停、聊天应用、不记录应用和采集游标都已撤下；留着的暂停标记会让人以为录音被挡住。 */
    fun dropRemovedSettings() {
        val stale = prefs.all.keys.filter { key ->
            key in setOf("paused", "pause.until", "blocked", "notification.chatApps") ||
                key.startsWith("cursor.") || key.startsWith("status.") || key.startsWith("since.") || key.endsWith(".android.usage") || key.endsWith(".android.notification")
        }
        if (stale.isNotEmpty()) prefs.edit().apply { stale.forEach(::remove) }.apply()
    }
}
