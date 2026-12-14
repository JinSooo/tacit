package top.jinso.tacit.summary

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.i18n.AppLang
import java.io.File
import java.util.Locale

class DeviceLocalPhoneSummaryTest {
    private val fixture = JSONObject(File("../../schema/fixtures/device-local-conversation.json").readText())
    private val wire = fixture.getJSONObject("wire")
    private val legacy = wire.getJSONObject("legacyPull").getJSONObject("reply")
        .getJSONArray("conversations").getJSONObject(0)
    private val group = SummaryGroup(legacy.getString("id"), legacy.getJSONArray("record_ids").strings(),
        legacy.getLong("start_ms"), legacy.getLong("end_ms"), null, false)
    private val wireTerms = wire.getJSONObject("newPull").getJSONObject("reply").getJSONArray("known_terms").strings()

    @Test fun onlyCurrentOwnSummariesStopAnEligibleSceneFromBeingWritten() {
        val case = freshness("legacy-summary-without-versions")
        val initial = case.getJSONObject("initial")
        val expect = case.getJSONObject("expect")
        assertEquals(listOf(group.id), initial.getJSONArray("mac_summaries").strings())
        assertEquals(emptyList<String>(), initial.getJSONArray("own").strings())
        assertEquals(emptyList<String>(), expect.getJSONArray("migratedToOwn").strings())
        val now = group.end + SummaryRules.GAP_MS
        assertEquals(expect.getJSONArray("eligible").strings(),
            eligiblePhoneSummaryGroups(listOf(group), emptyList(), emptySet(), now).map { it.id })
        val own = ConversationSummary(group.id, group.recordIds, group.start, group.end,
            "纸船用纸", "改用蓝纸。", emptyList())
        assertTrue(eligiblePhoneSummaryGroups(listOf(group), listOf(own), emptySet(), now).isEmpty())
    }

    @Test fun finalSaveUsesOriginalRevisionsAndTheNextAttemptUsesCorrectedTextAndEvidence() = runBlocking {
        val case = freshness("ordinary-local-or-synced")
        val initial = case.getJSONObject("initial")
        val expect = case.getJSONObject("expect")
        val before = initial.getJSONObject("rootRevisions").stringMap()
        val after = expect.getJSONObject("savedRevisions").stringMap()
        val oldText = initial.getJSONObject("own").getString(group.id)
        val newText = expect.getString("savedSummary")
        val state = Attempt(before)
        val first = state.write(before, input(oldText, before), save = { _, expected ->
            // The correction arrives after the model returns, at the final save.
            state.revisions = after
            assertEquals(before, expected)
            state.revisions == expected
        }) { messages ->
            val prompt = messages.getJSONObject(1).getString("content")
            assertTrue(oldText in prompt)
            assertFalse(newText in prompt)
            response(oldText)
        }
        assertEquals(expect.getBoolean("oldCommitAccepted"), first)
        val pointSources = expect.getJSONArray("savedEvidence").getJSONArray(0).objects().map {
            ConversationPointSource(it.getString("record_id"), it.getString("revision_id"), it.getInt("line_index"))
        }
        assertTrue(state.write(after, input(newText, after), save = { summary, expected ->
            assertEquals(state.revisions, expected)
            assertEquals(newText, summary.summary)
            assertEquals(listOf(pointSources), summary.pointSources)
            true
        }) { messages ->
            val prompt = messages.getJSONObject(1).getString("content")
            assertTrue(newText in prompt)
            assertFalse(oldText in prompt)
            response(newText)
        })
    }

    @Test fun withdrawnTermsFromTheFirstChunkStopLaterRequestsAndRetryWithEligibleLocalTerms() = runBlocking {
        val case = freshness("terms-withdrawn")
        val initial = case.getJSONObject("initial")
        val expect = case.getJSONObject("expect")
        val state = Attempt().apply {
            active = initial.getBoolean("ownModelEnabled")
            backend = SyncDestination(initial.getString("termsDestination"), "phone")
            terms = wireTerms
        }
        val chunks = SummaryChunks(listOf(
            SummaryChunk(1, "试用白纸。", emptyMap()),
            SummaryChunk(2, "改用蓝纸。", emptyMap()),
        ), total = 2, omitted = false, pointLimit = 2)
        val prompts = mutableListOf<String>()
        val saved = mutableListOf<String>()
        val obsolete = "试用白纸。"
        val rewritten = "改用蓝纸。"
        assertEquals(expect.getBoolean("retryWithLocalTerms"), state.write(input = chunks, save = { summary, _ ->
            saved += summary.summary
            true
        }) { messages ->
            prompts += messages.getJSONObject(1).getString("content")
            if (prompts.size == 1) {
                state.backend = SyncDestination("B", "phone")
                state.terms = emptyList()
                response(obsolete)
            } else {
                response(rewritten)
            }
        })
        assertEquals(expect.getBoolean("commitWithATerms"), obsolete in saved)
        assertEquals(listOf(rewritten), saved)
        assertEquals(4, prompts.size)
        val vocabularies = prompts.map { it.substringBefore("\n<data>") }
        assertTrue(wireTerms.all { it in vocabularies.first() })
        assertTrue(vocabularies.drop(1).all { vocabulary ->
            state.localName in vocabulary && wireTerms.none { it in vocabulary }
        })
        assertTrue(prompts[1].startsWith(SummaryPrompt.chunk(1, 2, AppLang.ZH)))
    }

    @Test fun withdrawnTermsInASingleRequestAreRecheckedBeforeSave() = runBlocking {
        val case = freshness("terms-withdrawn")
        val expect = case.getJSONObject("expect")
        val state = Attempt().apply { terms = wireTerms }
        var requests = 0
        val saved = mutableListOf<String>()
        assertEquals(expect.getBoolean("retryWithLocalTerms"), state.write(save = { summary, _ ->
            saved += summary.summary
            true
        }) {
            if (++requests == 1) {
                state.terms = emptyList()
                response("试用白纸。")
            } else {
                assertTrue(state.localName in it.getJSONObject(1).getString("content"))
                response("改用蓝纸。")
            }
        })
        assertEquals(expect.getBoolean("commitWithATerms"), "试用白纸。" in saved)
        assertEquals(listOf("改用蓝纸。"), saved)
        assertEquals(2, requests)
    }

    @Test fun anOverloadSurvivesWithdrawnTermsWithoutRetryingOrSavingAnObsoleteDraft() = runBlocking {
        for (busyOn in 1..2) {
            val state = Attempt().apply { terms = wireTerms }
            var requests = 0
            val failure = runCatching {
                state.write(save = { _, _ -> error("Obsolete draft") }) {
                    if (++requests < busyOn) response("已核对。选白纸。改蓝纸。周五送样。周一复查。")
                    else {
                        state.terms = emptyList()
                        529 to "{}"
                    }
                }
            }.exceptionOrNull() as? SummaryFailure
            assertEquals(SummaryError.SERVER, failure?.error)
            assertEquals(15 * 60_000L, failure?.retryAfterMs)
            assertEquals(busyOn, requests)
        }
    }

    @Test fun switchingBackendsDoesNotDiscardARequestUsingOnlyLocalNames() = runBlocking {
        val case = freshness("terms-withdrawn")
        val expect = case.getJSONObject("expect")
        val state = Attempt()
        var requests = 0
        assertEquals(expect.getBoolean("commitUsingOnlyLocal"), state.write { messages ->
            requests++
            assertTrue(state.localName in messages.getJSONObject(1).getString("content"))
            state.backend = SyncDestination("B", "phone")
            state.terms = wireTerms
            response("改用蓝纸。")
        })
        assertEquals(1, requests)
    }

    @Test fun unchangedTermsKeepTheResultWhenTheSameBackendAddsAnEntry() = runBlocking {
        val state = Attempt().apply { terms = wireTerms }
        var requests = 0
        assertTrue(state.write {
            requests++
            state.terms = wireTerms + state.localName
            response("改用蓝纸。")
        })
        assertEquals(1, requests)
    }

    @Test fun eachAttemptAndItsFormatRetryUseTheApplicationLanguageAtStart() = runBlocking {
        for (sample in fixture.getJSONArray("language").objects()) {
            var phone = sample.getString("phone")
            val state = Attempt().apply { if (!sample.isNull("hub")) terms = wireTerms }
            val expected = sample.optString("expectAttemptAndRetries", sample.getString("phone"))
            val systems = mutableListOf<String>()
            assertTrue(state.write(lang = appLanguage(phone)) { messages ->
                systems += messages.getJSONObject(0).getString("content")
                if (sample.has("duringAttemptPhoneChangesTo") && systems.size == 1) {
                    phone = sample.getString("duringAttemptPhoneChangesTo")
                    responseContent("not JSON")
                } else {
                    response("改用蓝纸。")
                }
            })
            val attempts = if (sample.has("expectNextJob")) 2 else 1
            assertEquals(List(attempts) { SummaryPrompt.system(appLanguage(expected), spellings = true) }, systems)
            assertFalse(sample.getBoolean("existingOwnRewritten"))
            if (sample.has("expectNextJob")) {
                assertTrue(state.write(lang = appLanguage(phone)) { messages ->
                    assertEquals(SummaryPrompt.system(appLanguage(sample.getString("expectNextJob")), spellings = true),
                        messages.getJSONObject(0).getString("content"))
                    response("改用蓝纸。")
                })
            } else {
                assertEquals(SummaryPrompt.system(appLanguage(sample.getString("expectNewOwn")), spellings = true), systems.single())
            }
        }
    }

    @Test fun turningOffTheModelWhileARequestIsInFlightPreventsSave() = runBlocking {
        val state = Attempt()
        assertFalse(state.write(save = { _, _ -> error("Disabled model must not save") }) {
            state.active = false
            response("改用蓝纸。")
        })
    }

    private inner class Attempt(var revisions: Map<String, String>? = group.recordIds.associateWith { it }) {
        var backend = SyncDestination("A", "phone")
        var terms = emptyList<String>()
        var active = true
        val localName = "陈星"

        suspend fun write(
            expected: Map<String, String> = requireNotNull(revisions),
            input: SummaryChunks = input(legacy.getString("summary"), expected),
            lang: AppLang = AppLang.ZH,
            save: (ConversationSummary, Map<String, String>) -> Boolean = { _, snapshot -> revisions == snapshot },
            generate: (JSONArray) -> Pair<Int, String>,
        ): Boolean {
            val client = SummaryClient(SummaryModel("https://api.example.test/v1", "fixture", ""), lang) { _, _, body ->
                generate(JSONObject(body).getJSONArray("messages"))
            }
            return writeVersionedPhoneSummary(this, group, input, expected, client, { active }, { revisions },
                { terms.takeIf { it.isNotEmpty() }?.let { backend to it } }, { listOf(localName) }, { throw it }, save = save)
        }
    }

    private fun input(text: String, revisions: Map<String, String>): SummaryChunks {
        val record = group.recordIds.last()
        return summaryChunks(listOf(SummaryTurn(group.start, "我",
            listOf(SummaryLine(text, ConversationPointSource(record, revisions.getValue(record), 0))))))
    }

    private fun freshness(id: String) = fixture.getJSONArray("freshness").objects().single { it.getString("id") == id }
    private fun appLanguage(code: String) = AppLang.resolve(Locale.forLanguageTag(code))
    private fun JSONArray.objects() = List(length(), ::getJSONObject)
    private fun JSONArray.strings() = List(length(), ::getString)
    private fun JSONObject.stringMap() = keys().asSequence().associateWith(::getString)

    private fun response(text: String) = responseContent(JSONObject().put("title", "纸船用纸").put("summary", text)
        .put("points", JSONArray().put(JSONObject().put("text", "核对用纸").put("lines", JSONArray().put(1)))).toString())

    private fun responseContent(content: String) =
        200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
}
