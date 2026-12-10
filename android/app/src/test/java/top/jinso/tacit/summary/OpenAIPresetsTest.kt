package top.jinso.tacit.summary

import java.io.File
import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class OpenAIPresetsTest {
    private fun JSONObject.fields(): Map<String, Any> = keys().asSequence().associateWith { name ->
        val value = get(name)
        if (value is JSONObject) value.fields() else value
    }

    @Test fun generatedCatalogMatchesTheSource() {
        val source = File("../../packages/model-settings/openai-presets.json").readText().trim()
        assertEquals(source, OPENAI_PRESETS_JSON.trim())
    }

    @Test fun summaryRequestsUseSharedProviderRulesAndOnlyReadTheAnswer() {
        val samples = JSONArray(File("../../schema/fixtures/openai-preset-requests.json").readText())
        for (index in 0 until samples.length()) {
            val sample = samples.getJSONObject(index)
            val base = sample.getString("base_url")
            val model = sample.getString("model")
            val context = "$base / $model"
            assertEquals(context, if (sample.isNull("preset")) null else sample.getString("preset"), openAIPreset(base)?.id)
            val requests = mutableListOf<JSONObject>()
            val client = SummaryClient(SummaryModel(base, model, "synthetic-key")) { _, _, body ->
                requests += JSONObject(body)
                val content = JSONObject.quote("""{"title":"展柜盘点","summary":"确认了展柜数量。","points":[]}""")
                200 to """{"choices":[{"finish_reason":"stop","message":{"content":$content,"reasoning_content":"虚构思考"}}]}"""
            }
            val transcript = listOf(SummaryTurn(0, "虚构说话人", listOf(SummaryLine("确认了展柜数量。"))))
            assertEquals(context, "展柜盘点", client.summarize(0, 60_000, summaryChunks(transcript)).title)
            val sent = requests.single()
            assertEquals(context, model, sent.remove("model"))
            val system = (sent.remove("messages") as JSONArray).getJSONObject(0).getString("content")
            assertTrue(context, system.contains("\"properties\""))
            assertEquals(context, sample.getJSONObject("parameters").fields(), sent.fields())
            client.test {}
            assertEquals(context, setOf("model", "messages"), requests.last().keys().asSequence().toSet())
        }
    }

    @Test fun catalogFailureKeepsRecommendedModelsAndWorkspaceMustBeFilled() {
        val deepseek = requireNotNull(openAIPreset("https://api.deepseek.com/chat/completions/"))
        val syntheticKey = "synthetic-key"
        val available = presetModelChoices(deepseek, syntheticKey) { url, key ->
            assertEquals("https://api.deepseek.com/models", url)
            assertEquals(syntheticKey, key)
            200 to """{"data":[{"id":"z-synthetic"},{"id":"deepseek-flash"},{"id":"a-synthetic"}]}"""
        }
        assertEquals(listOf("deepseek-flash", "deepseek-v4-pro", "a-synthetic", "z-synthetic"), available)
        assertEquals(deepseek.recommended(), presetModelChoices(deepseek, syntheticKey) { _, _ -> 503 to "" })
        assertEquals(deepseek.recommended(), presetModelChoices(deepseek, syntheticKey) { _, _ -> throw IOException() })

        val aliyun = openAIPresets.single { it.id == "dashscope" }
        assertEquals(aliyun.recommended(), presetModelChoices(aliyun, syntheticKey) { _, _ -> error("unexpected HTTP") })
        assertTrue(hasWorkspacePlaceholder(aliyun.address("synthetic.workspace")))
        assertThrows(SummaryFailure::class.java) { SummaryClient.endpointOf(aliyun.base) }
        val valid = aliyun.address("synthetic-42")
        assertEquals("synthetic-42", openAIPreset(valid)?.workspaceFor(valid))
        assertEquals("$valid/chat/completions", SummaryClient.endpointOf(valid))
    }
}
