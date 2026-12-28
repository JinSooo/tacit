package top.jinso.tacit.ui

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.ask.showAskButton
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.MacStatus
import java.io.IOException

class SettingsNavigationTest {
    @Test fun failedModelReadsDifferFromAnEmptyConfigurationAndCanRecover() {
        var data: String? = null
        fun read() = readLibraryValue { data?.let(::JSONObject) }
        assertTrue(read().isSuccess)
        assertNull(read().getOrThrow())
        data = "{"
        val failed = read()
        assertTrue(failed.isFailure)
        val phone = failed.getOrNull().configuredAskModel() != null
        assertFalse(showAskButton(null, phone))
        assertTrue(showAskButton(SyncDestination("desk", "phone"), phone))
        data = JSONObject().put("model", "paper-lamp").put("base", "https://model.example/v1").toString()
        assertEquals("paper-lamp", read().getOrThrow().configuredAskModel()?.model)
        assertThrows(CancellationException::class.java) { readLibraryValue { throw CancellationException() } }
        for (lang in listOf(AppLang.ZH, AppLang.EN)) {
            val strings = TestStrings(lang)
            assertNotEquals(strings.text(R.string.summary_off), strings.text(R.string.summary_settings_unavailable))
        }
    }

    @Test fun aSingleStatusReadFailureDoesNotEndEitherSubscription() = runBlocking {
        val records = MutableStateFlow(0L)
        val sync = MutableStateFlow(0L)
        val events = Channel<Result<MacStatus>>(Channel.UNLIMITED)
        val unpaired = MacStatus(null, "", false, 0L, 0, emptyMap(), null)
        val paired = unpaired.copy(name = "Exhibit desk")
        var attempts = 0
        val observer = launch {
            observeConnectionStatus(records, sync, {
                when (++attempts) {
                    1, 3 -> throw IOException("Fixture unavailable")
                    2 -> unpaired
                    else -> paired
                }
            }) { events.trySend(it) }
        }
        try {
            withTimeout(5_000) {
                assertTrue(events.receive().isFailure)
                sync.value++
                assertEquals(unpaired, events.receive().getOrThrow())
                records.value++
                assertTrue(events.receive().isFailure)
                records.value++
                assertEquals(paired, events.receive().getOrThrow())
                assertEquals(4, attempts)
            }
        } finally {
            observer.cancelAndJoin()
        }
    }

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
