package top.jinso.tacit.ui

import top.jinso.tacit.R
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.onboarding.CollectionHealth
import top.jinso.tacit.ui.onboarding.backgroundProblemCount

/** SettingsPage accepts these routes and the microphone page (Sources.AUDIO). */
internal object SettingsRoutes {
    const val MAC = "settings.mac"
    const val SPEECH = "settings.speech"
    const val SUMMARY = "settings.summary"
    const val RETENTION = "settings.retention"
    const val PHONE_ARCHIVE = "settings.phone-archive"
    const val FREE_SPACE = "settings.free-space"
    const val BACKGROUND = "settings.background"
    const val ADVANCED = "settings.advanced"
    const val RECENT_OPERATIONS = "settings.recent-operations"

    fun title(route: String?, strings: UiStrings, connectedComputer: String? = null): String? = when (route) {
        MAC -> connectedComputer ?: strings.text(R.string.connect_mac)
        SPEECH -> strings.text(R.string.speech_transcription)
        SUMMARY -> strings.text(R.string.ai_summaries)
        RETENTION -> strings.text(R.string.audio_retention)
        PHONE_ARCHIVE -> strings.text(R.string.phone_archive)
        FREE_SPACE -> strings.text(R.string.free_up_space)
        BACKGROUND -> strings.text(R.string.background_operation)
        ADVANCED -> strings.text(R.string.advanced)
        RECENT_OPERATIONS -> strings.text(R.string.diagnostic_history)
        else -> null
    }
}

/** The rows of 高级 that also appear on the settings home, for as long as they need the user's hand. */
internal fun homeProblemRoutes(modelsReady: Boolean?, summaryProblem: String?, health: CollectionHealth?): List<String> = listOfNotNull(
    SettingsRoutes.SPEECH.takeIf { modelsReady == false },
    SettingsRoutes.SUMMARY.takeIf { summaryProblem != null },
    SettingsRoutes.BACKGROUND.takeIf { health != null && backgroundProblemCount(health) > 0 },
)

/** The pages open above the settings home, the one on screen last. */
internal data class SettingsStack(val pages: List<String> = emptyList()) {
    val current: String? get() = pages.lastOrNull()
    val depth: Int get() = pages.size

    fun open(route: String) = SettingsStack(pages + route)

    fun back() = SettingsStack(pages.dropLast(1))

    /** A page the host asked for itself, such as from a notice outside settings, sits directly above the home. */
    fun showing(route: String?) = if (route == current) this else SettingsStack(listOfNotNull(route))
}
