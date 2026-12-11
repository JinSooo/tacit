package top.jinso.tacit.sync

import org.json.JSONException
import org.json.JSONObject
import top.jinso.tacit.audio.TranscriptionSettings
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.summary.SummaryClient
import top.jinso.tacit.summary.SummaryModel
import top.jinso.tacit.summary.summaryModelJson
import java.io.IOException

internal enum class CopySetting { SUMMARY, TRANSCRIPTION }

internal class PhoneSettingsCopy(
    val destination: SyncDestination,
    private val summary: SummaryModel?,
    private val transcription: TranscriptionSettings?,
) {
    fun has(section: CopySetting) = when (section) {
        CopySetting.SUMMARY -> summary != null
        CopySetting.TRANSCRIPTION -> transcription != null
    }

    fun write(section: CopySetting?, save: (JSONObject?, TranscriptionSettings?) -> Unit): Boolean {
        val summaryModel = summary?.takeIf { section != CopySetting.TRANSCRIPTION }
        val voiceModel = transcription?.takeIf { section != CopySetting.SUMMARY }
        if (summaryModel == null && voiceModel == null) return false
        save(summaryModel?.let { summaryModelJson(true, it) }, voiceModel)
        return true
    }
}

internal class PairSettingsCopy(private var offer: PhoneSettingsCopy?) {
    val pending get() = offer != null
    fun decide(use: Boolean): PhoneSettingsCopy? {
        val current = offer
        offer = null
        return current.takeIf { use }
    }
}

internal suspend fun readPhoneSettingsCopy(destination: SyncDestination, send: TimelineRequest): PhoneSettingsCopy? {
    val response = try {
        send("settings.copy", JSONObject())
    } catch (_: IOException) {
        // Also covers a previous hub which rejects unknown operations.
        return null
    } catch (_: DeviceRemoved) {
        return null
    } catch (_: JSONException) {
        return null
    }
    val summary = response.optJSONObject("summary")?.copySummaryModel()
    val transcription = response.optJSONObject("transcription")?.copyTranscriptionModel()
    if (summary == null && transcription == null) return null
    return PhoneSettingsCopy(destination, summary, transcription)
}

private fun JSONObject.copyKey(): String? =
    (opt("key") as? String)?.takeIf { key -> key.isNotEmpty() && key.all { it in '!'..'~' } }

private fun JSONObject.copySummaryModel(): SummaryModel? {
    val key = copyKey() ?: return null
    val base = opt("base_url") as? String ?: return null
    val model = (opt("model") as? String)?.takeIf(String::isNotBlank) ?: return null
    if (runCatching { SummaryClient.endpointOf(base) }.isFailure) return null
    val effort = (opt("reasoning_effort") as? String)?.takeIf { it in setOf("none", "low", "medium", "high") }
    return SummaryModel(base, model, key, effort)
}

private fun JSONObject.copyTranscriptionModel(): TranscriptionSettings? {
    val settings = TranscriptionSettings(
        cloud = true,
        provider = opt("preset") as? String ?: return null,
        workspace = opt("workspace_id") as? String ?: return null,
        base = opt("base_url") as? String ?: return null,
        model = opt("model") as? String ?: return null,
        key = copyKey() ?: return null,
    )
    return settings.takeIf { runCatching { it.target() }.getOrNull() != null }
}

internal fun JSONObject?.settingsCopyDestination(): SyncDestination? {
    if (this?.optString("role") !in setOf("view", "admin")) return null
    return liveDestination()
}
