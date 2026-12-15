package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.sources.Sources

class SettingsNavigationTest {
    @Test fun backFromTheMicrophoneRetracesTheBackgroundChecklist() {
        val microphone = SettingsStack().open(SettingsRoutes.BACKGROUND).open(Sources.AUDIO)
        assertEquals(2, microphone.depth)
        // The host naming the page already on top keeps what is under it.
        assertEquals(microphone, microphone.showing(Sources.AUDIO))
        val background = microphone.back()
        assertEquals(SettingsRoutes.BACKGROUND, background.current)
        assertNull(background.back().current)
        assertEquals(0, background.back().depth)
    }

    @Test fun aPageOpenedFromOutsideSettingsReturnsToTheHome() {
        val notice = SettingsStack().open(SettingsRoutes.SPEECH).showing(SettingsRoutes.BACKGROUND)
        assertEquals(1, notice.depth)
        assertNull(notice.back().current)
        assertEquals(SettingsRoutes.BACKGROUND, notice.open(Sources.AUDIO).back().current)
    }
}
