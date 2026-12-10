package top.jinso.tacit.data

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File

/**
 * The pure rules behind Vault's own summaries, checked against the freshness and delivery groups of
 * schema/fixtures/device-local-conversation.json. The same groups run through a real Vault in the device test
 * LocalSummaryVaultTest.
 */
class LocalSummaryRulesTest {
    private val fixture = JSONObject(File("../../schema/fixtures/device-local-conversation.json").readText())
    private fun group(name: String) = fixture.getJSONArray(name).let { list -> List(list.length()) { list.getJSONObject(it) } }
        .associateBy { it.getString("id") }
    private val freshness = group("freshness")
    private val delivery = group("delivery")
    private fun JSONObject.map(): Map<String, String> = keys().asSequence().associateWith(::getString)
    private fun JSONArray.strings() = List(length(), ::getString)

    @Test fun anEditWithdrawsTheSummaryAndOnlyTheNewVersionMayBeSaved() {
        val case = freshness.getValue("ordinary-local-or-synced")
        val before = case.getJSONObject("initial").getJSONObject("rootRevisions").map()
        val expect = case.getJSONObject("expect")
        val after = expect.getJSONObject("savedRevisions").map()
        assertTrue(ownSummaryCurrent(before, before))
        // The old summary and an old in-flight result both name the version before the edit.
        assertEquals(!expect.getBoolean("oldCommitAccepted"), !ownSummaryCurrent(before, after))
        assertTrue(ownSummaryCurrent(after, after))
        assertEquals(listOf("00000000000000000000000001"), expect.getJSONArray("withdrawnBeforeRewrite").strings())
    }

    @Test fun anOlderSummaryWithoutVersionsOnlyStaysWhileUnedited() {
        val case = freshness.getValue("legacy-own-revised")
        val initial = case.getJSONObject("initial")
        assertTrue(initial.isNull("record_revisions"))
        val current = initial.getJSONObject("currentRevisions").map()
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getJSONArray("display").length() > 0, ownSummaryCurrent(null, current))
        assertTrue(ownSummaryCurrent(null, current.mapValues { it.key }))
    }

    @Test fun aDestinationNeedsEveryRootAndEachUsedEditBeforeASummary() {
        val case = delivery.getValue("re-pair")
        val initial = case.getJSONObject("initial")
        val revisions = initial.getJSONObject("record_revisions").map()
        val byA = initial.getJSONArray("confirmedByA").strings().toSet()
        val byB = initial.getJSONArray("confirmedByB").strings().toSet()
        val expect = case.getJSONObject("expect")
        assertTrue(summaryDeliverable(revisions, byA::contains) { false })
        assertEquals(expect.getBoolean("uploadBeforeBCanVerifyRevision"), summaryDeliverable(revisions, byB::contains) { false })
        // An edit the destination itself sent counts as held by it.
        assertTrue(summaryDeliverable(revisions, byB::contains) { it == "00000000000000000000000005" })
        assertFalse(summaryDeliverable(revisions, { it == "00000000000000000000000005" }) { true })
        assertEquals(initial.getJSONArray("own").strings(), expect.getJSONArray("pendingForB").strings())
    }

    @Test fun termsComeWithTheirDestinationAndStopWhenItChanges() {
        val case = freshness.getValue("terms-withdrawn")
        val a = SyncDestination(case.getJSONObject("initial").getString("termsDestination"), "android-aaaaaaaa")
        val b = SyncDestination("B", "android-bbbbbbbb")
        var active: SyncDestination? = a
        var stored = listOf("纸船")
        val cache = SummaryTermsCache({ active }, { stored }, { stored = it })
        val started = cache.current()
        assertEquals(a to listOf("纸船"), started)
        active = b
        cache.clear() // a destination change clears the old list in the same write
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getBoolean("commitWithATerms"), cache.current() == started)
        assertNull("Nothing to retry with but local terms", cache.current())
        assertTrue(expect.getBoolean("retryWithLocalTerms") && expect.getBoolean("commitUsingOnlyLocal"))
        active = null
        stored = listOf("纸船")
        assertNull("Removed or disconnected: no backend terms", cache.current())
    }

    @Test fun legacyComputerSummariesAreNeitherShownNorMigrated() {
        val case = freshness.getValue("legacy-summary-without-versions")
        val expect = case.getJSONObject("expect")
        assertEquals(0, expect.getJSONArray("displayBeforeWrite").length())
        assertEquals(0, expect.getJSONArray("migratedToOwn").length())
        // Vault.summaries() is ownSummaries() only; the device test checks a filled legacy table.
        assertEquals(case.getJSONObject("initial").getJSONArray("mac_summaries").strings(), expect.getJSONArray("eligible").strings())
    }
}
