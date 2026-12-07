package top.jinso.tacit.data

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class SummaryTermsCacheTest {
    private val phone = SyncDestination("fixture-hub", "fixture-phone")
    private val newPhone = SyncDestination("fixture-hub", "repaired-phone")
    private val terms = listOf("Cobalt Shelf")
    private val payload = JSONArray(terms)
    private var active: SyncDestination? = phone
    private var persisted = emptyList<String>()
    private var writes = 0
    private fun open() = SummaryTermsCache({ active }, { persisted }, { persisted = it; writes++ })

    @Test fun savesVocabularyAcrossReloadAndIgnoresAnOldHubOrUnchangedReply() {
        val cache = open()
        assertEquals("", cache.requestHash(phone))
        cache.receive(phone, payload)
        assertEquals(terms, open().terms())
        assertEquals(64, open().requestHash(phone)?.length)
        cache.receive(phone, null)
        cache.receive(phone, payload)
        assertEquals(1, writes)
        assertEquals(terms, cache.terms())
        cache.receive(phone, JSONArray())
        assertTrue(persisted.isEmpty())
    }

    @Test fun shutdownAndDisconnectClearPersistedTermsAndRejectAnInFlightReply() {
        val cache = open()
        cache.receive(phone, payload)
        active = null
        cache.clear()
        cache.receive(phone, payload)
        assertNull(open().requestHash(phone))
        assertTrue(persisted.isEmpty())
        assertTrue(open().terms().isEmpty())

        active = phone
        cache.receive(phone, payload)
        active = newPhone
        cache.clear()
        cache.receive(phone, payload)
        assertTrue(persisted.isEmpty())
        assertEquals("", cache.requestHash(newPhone))
    }
}
