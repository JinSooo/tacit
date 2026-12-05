package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.onboarding.ChannelAccess
import top.jinso.tacit.ui.onboarding.CollectionHealth

class SettingsNavigationTest {
    private val healthy = CollectionHealth(
        microphoneGranted = true, audioEnabled = true, audioCaptureWanted = true, audioRunning = true, audioStarting = false,
        notificationsEnabled = true, audioChannel = ChannelAccess.ALLOWED,
        batteryExempt = true, backgroundRestricted = false, powerSave = false,
    )

    @Test fun eachProblemBringsOnlyItsOwnRowToTheHome() {
        assertEquals(listOf(SettingsRoutes.SPEECH), homeProblemRoutes(false, null, healthy))
        assertEquals(listOf(SettingsRoutes.SUMMARY), homeProblemRoutes(true, "Check the model settings", healthy))
        assertEquals(listOf(SettingsRoutes.BACKGROUND), homeProblemRoutes(true, null, healthy.copy(batteryExempt = false)))
        assertEquals(
            listOf(SettingsRoutes.SPEECH, SettingsRoutes.SUMMARY, SettingsRoutes.BACKGROUND),
            homeProblemRoutes(false, "Check the model settings", healthy.copy(powerSave = true)),
        )
    }

    @Test fun theHomeHasNoProblemCardWhenNothingNeedsAHand() {
        assertTrue(homeProblemRoutes(true, null, healthy).isEmpty())
        // Not read yet is not a problem.
        assertTrue(homeProblemRoutes(null, null, null).isEmpty())
        // With recording switched off, battery restrictions interrupt nothing.
        assertTrue(homeProblemRoutes(true, null, healthy.copy(audioCaptureWanted = false, batteryExempt = false)).isEmpty())
    }

    @Test fun backFromAPageUnderAdvancedReturnsThroughAdvanced() {
        val speech = SettingsStack().open(SettingsRoutes.ADVANCED).open(SettingsRoutes.SPEECH)
        assertEquals(2, speech.depth)
        val advanced = speech.back()
        assertEquals(SettingsRoutes.ADVANCED, advanced.current)
        assertNull(advanced.back().current)
        assertEquals(0, advanced.back().depth)
    }

    @Test fun backFromTheMicrophoneRetracesAProblemRowOnTheHome() {
        val microphone = SettingsStack().open(SettingsRoutes.BACKGROUND).open(Sources.AUDIO)
        val background = microphone.back()
        assertEquals(SettingsRoutes.BACKGROUND, background.current)
        assertNull(background.back().current)
    }

    @Test fun aPageOpenedFromOutsideSettingsReturnsToTheHome() {
        val notice = SettingsStack().showing(SettingsRoutes.BACKGROUND)
        assertEquals(1, notice.depth)
        assertNull(notice.back().current)
        assertEquals(SettingsRoutes.BACKGROUND, notice.open(Sources.AUDIO).back().current)
        // The host naming the page already on top keeps what is under it.
        val speech = SettingsStack().open(SettingsRoutes.ADVANCED).open(SettingsRoutes.SPEECH)
        assertEquals(speech, speech.showing(SettingsRoutes.SPEECH))
    }
}
