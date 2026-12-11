package top.jinso.tacit.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.summary.summaryModelConfig

class PhoneSettingsCopyTest {
    private val paired = SyncDestination("synthetic-hub", "synthetic-device")
    private val summary = JSONObject("""{"base_url":"https://summary.example/v1","model":"synthetic-summary","reasoning_effort":"high","key":"synthetic-summary-key"}""")
    private val transcription = JSONObject("""{"preset":"dashscope","workspace_id":"synthetic-workspace","base_url":"","model":"","key":"synthetic-transcription-key"}""")
    private fun response(includeSummary: Boolean, includeTranscription: Boolean) = JSONObject()
        .put("summary", if (includeSummary) summary else JSONObject.NULL)
        .put("transcription", if (includeTranscription) transcription else JSONObject.NULL)

    @Test fun pairedPhoneOffersOnlyUsableSettingsAndEachPageUsesItsOwnAvailability() = runBlocking {
        for (hasSummary in listOf(false, true)) for (hasTranscription in listOf(false, true)) {
            val reply = readPhoneSettingsCopy(paired) { op, body ->
                assertEquals("settings.copy", op)
                assertEquals(0, body.length())
                response(hasSummary, hasTranscription)
            }
            assertEquals(hasSummary || hasTranscription, reply != null)
            assertEquals(hasSummary, reply?.has(CopySetting.SUMMARY) == true)
            assertEquals(hasTranscription, reply?.has(CopySetting.TRANSCRIPTION) == true)
        }
        summary.put("base_url", "http://public.example/v1")
        transcription.put("workspace_id", "bad/workspace")
        assertNull(readPhoneSettingsCopy(paired) { _, _ -> response(true, true) })
    }

    @Test fun acceptingThePairingOfferWritesEnabledSettingsOnceThroughTheEncryptedStore() = runBlocking {
        val offer = requireNotNull(readPhoneSettingsCopy(paired) { _, _ -> response(true, true) })
        val pairing = PairSettingsCopy(offer)
        assertTrue(pairing.pending)
        var writes = 0
        pairing.decide(true)?.write(null) { savedSummary, savedTranscription ->
            writes++
            val state = requireNotNull(savedSummary)
            assertTrue(state.getBoolean("enabled"))
            val summaryModel = state.summaryModelConfig()
            assertEquals("synthetic-summary-key", summaryModel.key)
            assertEquals("high", summaryModel.reasoningEffort)
            assertEquals("synthetic-summary", summaryModel.model)
            val cloud = requireNotNull(savedTranscription)
            assertTrue(cloud.cloud)
            assertEquals("synthetic-transcription-key", cloud.key)
            assertEquals("synthetic-workspace", cloud.workspace)
        }
        assertEquals(1, writes)
        assertFalse(pairing.pending)
        assertNull(pairing.decide(true))
        assertFalse(offer.toString().contains("synthetic"))
    }

    @Test fun decliningConsumesThePairingOfferAndPageCopyOnlyWritesItsSection() = runBlocking {
        val offer = requireNotNull(readPhoneSettingsCopy(paired) { _, _ -> response(true, true) })
        val pairing = PairSettingsCopy(offer)
        assertNull(pairing.decide(false))
        assertFalse(pairing.pending)
        assertNull(pairing.decide(true))
        assertTrue(offer.write(CopySetting.SUMMARY) { summary, transcription ->
            assertNotNull(summary)
            assertNull(transcription)
        })
        assertTrue(offer.write(CopySetting.TRANSCRIPTION) { summary, transcription ->
            assertNull(summary)
            assertNotNull(transcription)
        })
    }

    @Test fun unsupportedHubOrOfflineIsSilentAndCancellationStillStopsTheRead() = runBlocking {
        for (status in listOf(400, 403, 404)) {
            assertNull(readPhoneSettingsCopy(paired) { op, _ -> throw DeviceStatus(status, op) })
        }
        assertNull(readPhoneSettingsCopy(paired) { _, _ -> throw MacUnavailable(false) })
        assertNull(readPhoneSettingsCopy(paired) { _, _ -> throw RelayWaiting() })
        try {
            readPhoneSettingsCopy(paired) { _, _ -> throw CancellationException("synthetic cancellation") }
            fail("Cancellation must propagate")
        } catch (_: CancellationException) {}
    }
}
