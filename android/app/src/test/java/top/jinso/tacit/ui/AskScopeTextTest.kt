package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.ask.AskScope
import top.jinso.tacit.data.SyncDestination

class AskScopeTextTest {
    @Test fun localFallbackAndNetworkChangesNeverRelabelAnAnswer() {
        val viewer = SyncDestination("sample-hub", "sample-phone")
        assertEquals(R.string.search_ask_phone, askScopeText(null))
        assertEquals(R.string.search_ask_computer, askScopeText(viewer))
        assertEquals(R.string.ask_phone_scope, askScopeText(viewer, AskScope.Phone))
        assertEquals(R.string.ask_computer_scope, askScopeText(null, AskScope.Computer(viewer)))
    }
}
