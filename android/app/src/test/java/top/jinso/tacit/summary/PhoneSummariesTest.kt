package top.jinso.tacit.summary

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.ParticipantAlias
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.decodeConversationSummary
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.atomic.AtomicInteger

class PhoneSummariesTest {
    private val chinese = TestStrings(AppLang.ZH)
    private val minute = 60_000L

    @Test fun longScenePreservesEveryMemberAndLatePrivacyWhenLoadedBackwards() {
        val fixture = JSONObject(File("../../schema/fixtures/device-local-conversation.json").readText()).getJSONObject("longConversation")
        val size = fixture.getInt("roots")
        val interval = fixture.getLong("intervalMs")
        val records = List(size) { index ->
            val start = index * interval
            SummaryRecording("paper-$index", start, start + interval, null, index == size - 1)
        }
        val after = SummaryRecording("next", size * interval + 11 * minute, null, null, false)
        val groups = groupConversations((records + after).asReversed())
        assertEquals(2, groups.size)
        assertEquals(records.map { it.id }, groups[0].recordIds)
        assertEquals(size * interval, groups[0].end)
        assertTrue(groups[0].private)
        assertFalse(groups[1].private)
    }
    private fun record(id: String, start: Long, end: Long?, sensitivity: String = "normal") =
        HistoryRecord(id, "android.audio", "对话记录", "", start * minute, end?.let { it * minute }, null, sensitivity, null, 0)

    @Test fun longSceneRendersOnceAndKeepsEditedNamedAndRedactedLinesInOriginalOrder() {
        val sample = JSONObject(File("../../schema/fixtures/device-local-conversation.json").readText()).getJSONObject("longConversation")
        val rows = List(sample.getInt("roots")) { i ->
            val r = record("r-$i", i.toLong(), null).copy(body = "[10:00:00] 对方 1：第${i}次试验。")
            val edit = if (i == 1) r.copy(id = "edit", body = "改用薄纸。") else null
            val names = if (i == 2) mapOf("1" to ParticipantAlias("1", "小舟", "rev")) else emptyMap()
            SummaryTranscript(r, edit, names)
        }
        var renders = 0
        val turns = summaryGroupTurns(rows) { originals ->
            renders++
            assertEquals(rows.size - 2, originals.size)
            assertFalse("r-1" in originals || "r-2" in originals)
            originals.mapValues { (id, body) ->
                if (id == "r-3") "小青：未脱敏内容。" else body.replace("对方 1", "小青")
            }
        }
        assertEquals(1, renders)
        assertEquals(rows.map { it.record.id }, turns.map { it.lines.single().source!!.recordId })
        assertEquals("小青", turns.first().speaker)
        assertEquals("改用薄纸。", turns[1].lines.single().text)
        assertEquals(ConversationPointSource("r-1", "edit", 0), turns[1].lines.single().source)
        assertEquals("小舟", turns[2].speaker)
        assertEquals("第3次试验。", turns[3].lines.single().text)
        summaryGroupTurns(rows.subList(1, 3)) { error("No audio lookups for edited or named lines") }
    }

    private fun reply(summary: String): Pair<Int, String> {
        val content = JSONObject().put("title", "展柜盘点").put("summary", summary).put("points", JSONArray())
        return 200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content.toString())}}}]}"""
    }

    private fun turn(at: Long, speaker: String, text: String, source: ConversationPointSource? = null) =
        SummaryTurn(at, speaker, listOf(SummaryLine(text, source)))

    private fun SummaryClient.summarize(start: Long, end: Long, text: String,
        onRetryPause: (SummaryFailure) -> Unit = { throw it }): WrittenSummary =
        summarize(start, end, summaryChunks(listOf(turn(start, "我", text))), onRetryPause)

    private fun systemBytesHash(request: String): String {
        val messages = JSONObject(request).getJSONArray("messages")
        val system = messages.getJSONObject(0).getString("content")
        return MessageDigest.getInstance("SHA-256").digest(system.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }

    @Test fun firstValidSaveEnablesSummariesButEditsRespectTheUsersSwitch() {
        val first = SummaryModel("https://api.example.com/v1", "first", "")
        val second = first.copy(model = "second")
        val incomplete = summaryModelJson(false, first.copy(model = ""))
        assertTrue(savedSummaryModel(null, first, turnOn = false).getBoolean("enabled"))
        assertTrue(savedSummaryModel(incomplete, first, turnOn = false).getBoolean("enabled"))
        val off = summaryModelJson(false, first)
        assertFalse(savedSummaryModel(off, second, turnOn = false).getBoolean("enabled"))
        assertTrue(savedSummaryModel(off, second, turnOn = true).getBoolean("enabled"))
    }

    @Test fun groupsLikeTheHub() {
        // Joined while the next starts within 10 minutes of the latest end; one private record makes the whole one private.
        val groups = groupConversations(listOf(record("C", 25, 26, "private"), record("A", 0, 5), record("B", 15, 20), record("D", 40, null))
            .map { SummaryRecording(it.id, it.start, it.end, it.app, it.sensitivity == "private") })
        assertEquals(listOf(listOf("A", "B", "C"), listOf("D")), groups.map { it.recordIds })
        assertEquals(listOf(true, false), groups.map { it.private })
        assertEquals(26 * minute, groups[0].end)
        assertEquals(40 * minute, groups[1].end)
    }

    @Test fun longTranscriptsKeepWholeTurnsAndEvenlySampleAtMostFourChunks() {
        val turns = (0..8).map { turn(0, "我", "话轮${it}。" + "😀".repeat(8)) }
        val input = summaryChunks(turns, budget = 27)
        assertTrue(input.omitted)
        assertEquals(9, input.total)
        assertEquals(listOf(1, 3, 6, 9), input.chunks.map { it.index })
        assertEquals(listOf(1, 3, 6, 9), input.chunks.flatMap { it.sources.keys })
        assertEquals(listOf(0, 2, 5, 8).map { i -> "#0${"⓪①②③④⑤⑥⑦⑧⑨"[i + 1]}${turns[i].lines.single().text}" },
            input.chunks.map { it.text.substringAfter("我") })
        // A monologue is cut at sentence boundaries and repeats the header and source.
        val source = ConversationPointSource("r", "r", 0)
        val oversized = summaryChunks(listOf(turn(0, "我", "先看展柜。".repeat(5), source)), budget = 20)
        assertEquals(listOf("先看展柜。".repeat(2), "先看展柜。".repeat(2), "先看展柜。"),
            oversized.chunks.map { it.text.substringAfter("我").substring(3) })
        assertEquals(List(3) { source }, oversized.chunks.flatMap { it.sources.values })
        assertFalse(oversized.omitted)
        assertTrue(oversized.chunks.isNotEmpty())
        assertTrue(oversized.chunks.all { it.text.codePointCount(0, it.text.length) <= 20 })
    }

    @Test fun longConversationSendsTheMiddleDecisionAndMergesInChronologicalOrder() {
        val opening = "先提议使用蓝色标记。" + "先核对展柜。".repeat(1740)
        val middle = "决定周六盘点。" + "逐项核对照明。".repeat(1700)
        val ending = "更正：最终改为红色标记。" + "检查备品位置。".repeat(1770)
        val candidates = listOf("提议蓝色标记。决定周六盘点。", "更正为红色标记。", "最终采用红色标记。周六盘点。")
        val prompts = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, body ->
            prompts += JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            val lines = listOf("[2,3]", "[3,1]", "[3,1,2]")[prompts.lastIndex]
            val content = """{"title":"展柜盘点安排","summary":"${candidates[prompts.lastIndex]}","points":[{"text":"核对展柜","lines":$lines}]}"""
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
        }
        val sources = (0..2).map { ConversationPointSource("r", "r", it) }
        val input = summaryChunks(listOf(
            turn(0, "我", opening, sources[0]), turn(7 * minute, "对方 1", middle, sources[1]),
            turn(15 * minute, "我", ending, sources[2]),
        ))
        val result = client.summarize(0, 20 * minute, input) {}
        assertEquals(3, prompts.size)
        assertTrue(opening in prompts[0] && middle in prompts[0] && ending in prompts[1])
        assertTrue("以后面的更正为准" in prompts[2])
        assertTrue(prompts.all { "这场对话最多写 6 条要点" in it })
        assertTrue(prompts[2].indexOf(candidates[0]) in 0 until prompts[2].indexOf(candidates[1]))
        assertEquals(candidates[2], result.summary)
        assertEquals(listOf(listOf(1, 2), listOf(3)), input.chunks.map { it.sources.keys.toList() })
        assertTrue("\"lines\":[2]" in prompts[2] && "\"lines\":[3]" in prompts[2])
        assertEquals(listOf(listOf(sources[2], sources[1])), input.pointSources(result.points))
    }

    @Test fun writesSourcesAgainstTheImmutableTranscriptEvenWithRefreshedSpeakerNames() {
        val opening = "核对宽度。" + "逐项清点展具。".repeat(100)
        val original = record("r", 0, 1).copy(body = "[10:00:05] 我：$opening\n[10:00:06] 对方 1：嗯。\n" +
            "[10:00:07] 对方 1：周六带底座。\n[10:00:07] 对方 1：带上清单。")
        val rendered = "我：$opening\n小林：嗯。\n小林：周六带底座。\n小林：带上清单。"
        val input = summaryChunks(summaryTurns(original, null, rendered))
        val prompts = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, body ->
            prompts += JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            val content = """{"title":"展柜盘点","summary":"核对了展柜。","points":[{"text":"底座和清单","lines":[2,999,3]},
                {"text":"改时间","lines":[99]},{"text":"约车辆"}]}"""
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
        }
        val result = client.summarize(0, minute, input)
        assertEquals(1, prompts.size)
        assertTrue("小林②周六带底座。" in prompts.single())
        assertTrue("②嗯。" !in prompts.single())
        assertEquals(listOf("底座和清单", "改时间", "约车辆"), result.points.map(SummaryPoint::text))
        val sources = input.pointSources(result.points)
        assertEquals(listOf(listOf(ConversationPointSource("r","r",2), ConversationPointSource("r","r",3)), emptyList(), emptyList()), sources)
        val corrected = original.copy(id = "correction", body = "改到周五。")
        assertEquals(ConversationPointSource("r", "correction", 0), summaryTurns(original, corrected, rendered).single().lines.single().source)
        val mismatched = summaryTurns(original, null, rendered.replace("周六", "周日"))
        assertTrue(mismatched.flatMap { it.lines }.any { it.text == "周六带底座。" })
    }

    @Test fun decodesBothWireVersionsAndDropsDeletedOrSupersededSources() {
        val wire = JSONObject("""{"id":"r","record_ids":["r","r2"],"start_ms":0,"end_ms":5000,
          "title":"展柜盘点","summary":"核对了展柜。","points":["带底座","带清单"]}""")
        val old = decodeConversationSummary(wire)
        assertNull(old.pointSources)
        assertFalse(old.uploadJson().has("point_sources"))
        wire.put("point_sources", JSONArray("""[[{"record_id":"r","revision_id":"r","line_index":1}],
          [{"record_id":"r2","revision_id":"r2","line_index":0}]]"""))
        // Released Android 0.12.0 reads these exact keys explicitly in Vault.saveMacSummaries.
        fun releasedRow(json: JSONObject) = listOf(json.getString("id"), json.getJSONArray("record_ids").toString(),
            json.getLong("start_ms"), json.getLong("end_ms"), json.getString("title"), json.getString("summary"),
            json.getJSONArray("points").toString())
        assertEquals(releasedRow(JSONObject(wire.toString()).apply { remove("point_sources") }), releasedRow(wire))
        val current = decodeConversationSummary(wire)
        val sources = listOf(listOf(ConversationPointSource("r", "r", 1)), listOf(ConversationPointSource("r2", "r2", 0)))
        assertEquals(sources, current.pointSources)
        val uploaded = current.uploadJson().put("start_ms", 0).put("end_ms", 5000)
        assertEquals(current, decodeConversationSummary(JSONObject(uploaded.toString())))
        val updated = current.withCurrentSources { id ->
            if (id == "r") record("replacement", 0, 1).copy(body = "原文\n新版本正文") else null
        }
        assertEquals(listOf(emptyList<ConversationPointSource>(), emptyList()), updated.pointSources)
        assertEquals(old.points, updated.points)
        assertEquals(sources, current.withCurrentSources { id -> record(id, 0, 1).copy(body = "第一句\n第二句") }.pointSources)
    }

    @Test fun repliesAreCheckedWithTheMacsLimits() {
        val (ok, _) = parseSummary("<think>先想一想</think>```json\n{\"title\":\"新办公室装修预算\",\"summary\":\"约好周五看预算表。\",\"points\":[{\"text\":\"带上预算表\"},{\"text\":\"\"}]}\n```")
        assertEquals(WrittenSummary("新办公室装修预算", "约好周五看预算表。", listOf(SummaryPoint("带上预算表"))), ok)
        assertNull(parseSummary("{\"title\":\"${"长".repeat(41)}\",\"summary\":\"x\",\"points\":[]}").first)
        val reply = JSONObject().put("title", "t").put("summary", "x")
        val points = JSONArray(List(7) { JSONObject().put("text", "point ${it + 1}") })
        assertEquals(7, parseSummary(reply.put("points", points).toString()).first?.points?.size)
        assertNull(parseSummary(reply.put("points", points.put(JSONObject().put("text", "point 8"))).toString()).first)
        assertNull(parseSummary("不是 JSON").first)
    }

    @Test fun parserEnforcesAllLanguageSpecificSchemaLimits() {
        for ((lang, limits) in listOf(AppLang.ZH to listOf(40, 400, 120), AppLang.EN to listOf(80, 700, 200))) {
            val (title, summary, point) = limits
            fun reply(t: Int, s: Int, p: Int) = JSONObject()
                .put("title", "t".repeat(t)).put("summary", "s".repeat(s))
                .put("points", JSONArray(listOf(JSONObject().put("text", "p".repeat(p))))).toString()
            assertTrue(parseSummary(reply(title, summary, point), lang).first != null)
            assertNull(parseSummary(reply(title + 1, summary, point), lang).first)
            assertNull(parseSummary(reply(title, summary + 1, point), lang).first)
            assertNull(parseSummary(reply(title, summary, point + 1), lang).first)
        }
        assertNull(parseSummary("""{"title":"t","summary":"s"}""", AppLang.EN).first)
        assertNull(parseSummary("""{"title":42,"summary":"s","points":[]}""", AppLang.EN).first)
        assertNull(parseSummary("""{"title":"t","summary":"s","points":[42]}""", AppLang.EN).first)
    }

    @Test fun sharedTranscriptsMapEveryModelNumberToItsOwnOriginalLine() {
        val samples = JSONArray(File("../../schema/fixtures/conversation-summary-input.json").readText())
        val markers = Regex("(?:#([0-9]+))?([⓪①②③④⑤⑥⑦⑧⑨])")
        for (i in 0 until samples.length()) {
            val sample = samples.getJSONObject(i)
            val name = sample.getString("name")
            val inputs = sample.getJSONArray("records")
            val bodies = mutableMapOf<String, String>()
            val turns = (0 until inputs.length()).flatMap { index ->
                val entry = inputs.getJSONObject(index)
                val key = entry.getString("key")
                val start = if (entry.getString("start") == "10:00:00") 0L else 30_000L
                val original = record(key, 0, 1).copy(body = entry.getString("body"), start = start)
                val correction = entry.optString("correction").takeIf(String::isNotEmpty)?.let {
                    original.copy(id = "$key-v2", body = it)
                }
                bodies[original.id] = original.body
                if (correction != null) bodies[correction.id] = correction.body
                summaryTurns(original, correction, original.body)
            }
            val input = summaryChunks(turns)
            val chunk = input.chunks.single()
            val actual = markers.findAll(chunk.text).toList()
            val expected = sample.getJSONArray("android")
            assertEquals(name, expected.length(), actual.size)
            var prefix = 0
            for ((index, mark) in actual.withIndex()) {
                val item = expected.getJSONObject(index)
                mark.groups[1]?.value?.toInt()?.let { prefix = it }
                val number = prefix * 10 + "⓪①②③④⑤⑥⑦⑧⑨".indexOf(mark.groupValues[2])
                assertEquals(name, item.getInt("number"), number)
                val text = item.getString("text")
                assertTrue(name, chunk.text.substring(mark.range.last + 1).startsWith(text))
                val source = ConversationPointSource(item.getString("record"), item.getString("revision"), item.getInt("line_index"))
                assertEquals(name, source, chunk.sources[number])
                assertTrue(name, bodies.getValue(source.revisionId).split('\n')[source.lineIndex].contains(text))
            }
        }
    }

    @Test fun sharedFixturesComputePointLimitsFromSpeechInTheWholeConversation() {
        val fixture = JSONObject(File("../../schema/fixtures/conversation-summary-point-limits.json").readText())
        val boundaries = fixture.getJSONArray("boundaries")
        for (i in 0 until boundaries.length()) {
            val sample = boundaries.getJSONObject(i)
            val parts = sample.getJSONArray("parts")
            val lines = List(parts.length()) { j ->
                val part = parts.getJSONObject(j)
                SummaryLine(part.getString("text").repeat(part.getInt("repeat")))
            }
            val turns = listOf(SummaryTurn(0, "虚构说话人", lines))
            assertEquals(sample.getInt("units"), summarySpeechUnits(turns))
            assertEquals(sample.getInt("pointLimit"), summaryChunks(turns).pointLimit)
        }
    }

    @Test fun overBudgetPointsAndTheirSourcesAreDroppedWithoutRetry() {
        val fixture = JSONObject(File("../../schema/fixtures/conversation-summary-point-limits.json").readText())
            .getJSONObject("overflow")
        val prompts = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, body ->
            prompts += JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            val content = JSONObject.quote(fixture.getJSONObject("reply").toString())
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":$content}}]}"""
        }
        val utterances = fixture.getJSONArray("utterances")
        val lines = List(utterances.length()) { i ->
            val part = utterances.getJSONObject(i)
            SummaryLine(part.getString("text").repeat(part.getInt("repeat")), ConversationPointSource("r", "r", i))
        }
        val input = summaryChunks(listOf(SummaryTurn(0, "我", lines)))
        val actual = client.summarize(0, minute, input)
        val kept = fixture.getJSONArray("kept")
        val expected = List(kept.length()) { i ->
            val point = kept.getJSONObject(i)
            val refs = point.getJSONArray("lines")
            SummaryPoint(point.getString("text"), List(refs.length(), refs::getInt))
        }
        assertEquals(1, prompts.size)
        assertTrue("这场对话最多写 ${fixture.getInt("pointLimit")} 条要点" in prompts.single())
        assertEquals(expected, actual.points)
        assertEquals(expected.map { point -> point.lines.map { lines[it - 1].source } }, input.pointSources(actual.points))
    }

    @Test fun sharedFixturesCheckSentenceCountsPointsAndEnglishWordLimits() {
        val samples = JSONArray(File("../../schema/fixtures/conversation-summary-output.json").readText())
        fun output(json: JSONObject): WrittenSummary {
            val points = json.getJSONArray("points")
            return WrittenSummary(json.getString("title"), json.getString("summary"), List(points.length()) { i ->
                val point = points.getJSONObject(i)
                val lines = point.getJSONArray("lines")
                SummaryPoint(point.getString("text"), List(lines.length(), lines::getInt))
            })
        }
        val mismatches = (0 until samples.length()).mapNotNull { i ->
            val sample = samples.getJSONObject(i)
            val lang = requireNotNull(AppLang.fromHub(sample.getString("lang")))
            val sent = sample.optJSONArray("transcriptLines")
            val allowed = if (sent == null) emptySet() else List(sent.length(), sent::getInt).toSet()
            val actual = checkSummaryOutput(requireNotNull(parseSummary(sample.getJSONObject("input").toString(), lang, allowed).first), lang)
            val expected = sample.optJSONObject("output")?.let(::output) to
                sample.opt("problem")?.takeUnless { it == JSONObject.NULL }?.toString()
            if (actual == expected) null else "${sample.getString("name")}: expected $expected, got $actual"
        }
        assertEquals(emptyList<String>(), mismatches)
    }

    @Test fun legacyStringPointsAreAcceptedWithoutRetry() {
        var calls = 0
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, _ ->
            calls++
            val content = JSONObject.quote("""{"title":"展柜盘点","summary":"定了盘点。","points":["带图纸"]}""")
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":$content}}]}"""
        }
        val input = summaryChunks(listOf(turn(0, "我", "定了盘点。还要带上图纸。")))
        val summary = client.summarize(0, minute, input)
        assertEquals(listOf(SummaryPoint("带图纸")), summary.points)
        assertEquals(listOf(emptyList<ConversationPointSource>()), input.pointSources(summary.points))
        assertEquals(1, calls)
    }

    @Test fun fiveSentencesRetryOnceThenKeepFourWholeSentencesFromTheRetry() {
        val prompts = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, body ->
            prompts += JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            val summary = if (prompts.size == 1) "确认颜色。核对图纸。安排盘点。讨论备件。周五复查。"
                else "确认尺寸。完成试装。选定红色。周六盘点。周五复查。"
            val content = """{"title":"展柜盘点","summary":"$summary","points":[{"text":"选定红色。"},{"text":"带图纸"},{"text":" 带图纸 "}]}"""
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
        }
        assertEquals(WrittenSummary("展柜盘点", "确认尺寸。完成试装。选定红色。周六盘点。", listOf(SummaryPoint("带图纸"))),
            client.summarize(0, minute, "10:00 我：定了盘点"))
        assertEquals(2, prompts.size)
        assertTrue("摘要有 5 句，最多 4 句" in prompts[1])
    }

    @Test fun englishSummaryUsesTheEnglishPromptAndRetryWhileKeepingTheCanonicalTranscript() {
        val sent = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", ""), AppLang.EN) { _, _, body ->
            sent += body
            val content = if (sent.size == 1) "Not JSON" else """{"title":"Budget","summary":"We set the budget.","points":[]}"""
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
        }
        assertEquals("Budget", client.summarize(0, minute, "10:00 我：We set the budget.").title)
        assertEquals("d3dd3971ef1dae8d086dc73779a5605a8da294da1cf2298d0aabe1f269f5cf3b", systemBytesHash(sent.first()))
        assertTrue(sent.all { "Write at most 2 points for this conversation, most important first; use an empty array if there are none." in it })
        assertTrue(sent.first().contains("我：We set the budget."))
        assertTrue(sent.last().contains("The previous reply did not match the schema"))
        assertEquals("Check your API key.", SummaryError.AUTH.reason(TestStrings(AppLang.EN)))
    }

    @Test fun retriesOnceWithTheReason() {
        val sent = mutableListOf<String>()
        val replies = ArrayDeque(listOf("随便说点什么", "{\"title\":\"预算讨论\",\"summary\":\"定了预算。\",\"points\":[]}"))
        val client = SummaryClient(SummaryModel("https://api.example.com/v1/chat/completions", "m", "k")) { url, headers, body ->
            assertEquals("https://api.example.com/v1/chat/completions", url)
            assertEquals("Bearer k", headers["Authorization"])
            sent += body
            200 to """{"choices":[{"finish_reason":"stop","message":{"content":${org.json.JSONObject.quote(replies.removeFirst())}}}]}"""
        }
        assertEquals("预算讨论", client.summarize(0, minute, "10:00 我：定预算").title)
        assertEquals("285407ca6530eeb698541df9dfbac1cbef888e41dd4ab424cd28fca89f0257af", systemBytesHash(sent.first()))
        assertTrue(sent[1].contains("上一次的输出不符合要求"))
    }

    @Test fun aTruncatedChatReplyGetsOneRetryRequestingShorterOutput() {
        val sent = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", ""), AppLang.EN) { _, _, body ->
            sent += JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            if (sent.size == 1) 200 to """{"choices":[{"finish_reason":"length","message":{"content":"{"}}]}"""
            else {
                val content = """{"title":"Display case trial","summary":"We confirmed the width.","points":[]}"""
                200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
            }
        }
        assertEquals("Display case trial", client.summarize(0, minute, "10:00 我：We confirmed the width.").title)
        assertEquals(2, sent.size)
        assertTrue("the output was cut off; make it substantially shorter" in sent[1])
        assertTrue("at most one short point" in sent[1])
    }

    @Test fun twoInvalidRepliesBackOffTheFirstConversationButStillSaveTheNext() = runBlocking {
        val model = SummaryModel("https://api.example.com/v1", "m", "")
        val sent = mutableListOf<String>()
        val client = SummaryClient(model) { _, _, body ->
            val prompt = JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            sent += prompt
            if ("假设甲场" in prompt) {
                if (sent.size == 1) 200 to "not a JSON envelope"
                else 200 to """{"choices":[{"finish_reason":"stop","message":{"content":"{not-valid"}}]}"""
            } else {
                val content = """{"title":"展柜盘点","summary":"定了盘点时间。","points":[]}"""
                200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
            }
        }
        val backoff = SummaryBackoff()
        val saved = mutableListOf<String>()
        backoff.prepare(model, AppLang.ZH, 0)
        assertEquals(1, runPhoneRound(listOf("甲", "乙").map { SummaryAttempt(it, it) }, backoff, 0, write = { (id), _ ->
            client.summarize(0, minute, "假设${id}场")
            saved += id
            true
        }, onFailure = { _, error ->
            assertEquals(SummaryError.FORMAT, error.error)
        }))
        assertEquals(listOf("乙"), saved)
        assertEquals(3, sent.size)
        assertTrue("返回内容不是有效的 JSON" in sent[1])
        val first = SummaryAttempt("甲", "甲")
        fun ready(attempt: SummaryAttempt, minutes: Int) =
            backoff.orderedReady(listOf(attempt), minutes * minute) { it }.isNotEmpty()
        assertFalse(ready(first, 59))
        assertTrue(ready(first, 60))
        backoff.fail(first, 60 * minute)
        assertFalse(ready(first, 419))
        assertTrue(ready(first, 420))
        backoff.fail(first, 420 * minute)
        assertFalse(ready(first, 420 + 23 * 60))
        assertTrue(ready(first, 420 + 24 * 60))
        val changed = first.copy(key = "新内容")
        assertTrue(ready(changed, 421))
        backoff.fail(changed, 421 * minute)
        backoff.prepare(model.copy(model = "replacement"), AppLang.ZH, 421 * minute)
        assertTrue(ready(changed, 421))
    }

    @Test fun serviceCooldownMatchesTheHubAndSurvivesRestart() = runBlocking {
        val cases = JSONArray(File("../../schema/fixtures/model-service-cooldown.json").readText())
        val now = Instant.parse("2026-02-01T15:55:00Z").toEpochMilli()
        val zone = ZoneOffset.ofHours(8)
        for (index in 0 until cases.length()) {
            val sample = cases.getJSONObject(index)
            val statuses = sample.getJSONArray("statuses")
            val calls = AtomicInteger()
            val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
            val serving = launch(Dispatchers.IO) {
                while (!server.isClosed) {
                    val socket = try { server.accept() } catch (e: SocketException) { if (server.isClosed) break else throw e }
                    socket.use {
                        it.soTimeout = 3_000
                        // ISO-8859-1 counts each byte once, including in the UTF-8 request body.
                        val input = it.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                        val headers = generateSequence(input::readLine).takeWhile(String::isNotEmpty).toList()
                        val size = headers.first { line -> line.startsWith("Content-Length:", true) }.substringAfter(':').trim().toLong()
                        check(input.skip(size) == size)
                        val status = statuses.optInt(calls.getAndIncrement(), 200)
                        val retry = if (status == 529 && sample.has("retryAfter")) "Retry-After: ${sample.getString("retryAfter")}\r\n" else ""
                        val bytes = (if (status == 200) reply("约定周五盘点。").second else "busy").toByteArray()
                        val head = "HTTP/1.1 $status Fixture\r\n${retry}Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                        it.getOutputStream().write(head.toByteArray() + bytes)
                    }
                }
            }
            try {
                val model = SummaryModel("http://127.0.0.1:${server.localPort}/v1", "fixture", "")
                val client = SummaryClient(model)
                var state = summaryModelJson(true, model)
                val backoff = SummaryBackoff()
                val items = listOf("甲", "乙", "丙").map { SummaryAttempt(it, it) }
                val saved = mutableListOf<String>()
                suspend fun run(at: Long, until: Long = 0) {
                    if (!state.canStartSummary(at, until)) return
                    runPhoneRound(if (sample.isNull("pause")) items.take(statuses.length()) else items, backoff, at,
                        write = { (id), onPause ->
                            client.summarize(0, minute, "假设${id}场", onRetryPause = onPause)
                            saved += id
                            state.clearSummaryFailure()
                            true
                        }, onFailure = { _, error -> state.recordSummaryFailure(error, at) })
                }
                run(now)
                assertEquals(sample.toString(), statuses.length(), calls.get())
                if (sample.isNull("pause")) {
                    assertFalse(state.has("pausedUntil"))
                    assertNull(state.summaryProblem()?.messageAt(now, chinese, zone))
                    continue
                }
                state = JSONObject(state.toString())
                val until = now + sample.getLong("minutes") * minute
                assertEquals(until, state.getLong("pausedUntil"))
                val problem = requireNotNull(state.summaryProblem())
                val busy = sample.getString("pause") == "server_error"
                assertEquals(if (busy) SummaryError.SERVER else SummaryError.TIMEOUT, problem.error)
                val message = requireNotNull(problem.messageAt(now, chinese, zone))
                assertTrue(message.contains(if (busy) "模型服务繁忙" else "连续超时"))
                if (until == now + 15 * minute) assertTrue(message.contains("00:10"))
                assertNull(problem.messageAt(until, chinese, zone))
                run(until - 1)
                assertEquals(statuses.length(), calls.get())
                run(until, until)
                assertEquals(if (busy) listOf("甲", "乙", "丙") else listOf("丙"), saved)
                assertNull(state.summaryProblem())
                assertFalse(state.canStartSummary(until, until))
            } finally {
                server.close()
                serving.join()
            }
        }
    }

    @Test fun retryAfterDateAndConcurrentFailuresCannotShortenAnOverloadPause() {
        val now = Instant.parse("2026-02-01T12:00:00Z").toEpochMilli()
        val delay = overloadDelay("Sun, 01 Feb 2026 12:45:00 GMT", now)
        assertEquals(45 * minute, delay)
        assertEquals(15 * minute, overloadDelay("invalid", now))
        val model = SummaryModel("https://api.example.com/v1", "fixture", "")
        val state = summaryModelJson(true, model)
        state.recordSummaryFailure(SummaryFailure(SummaryError.SERVER, delay), now)
        state.recordSummaryFailure(SummaryFailure(SummaryError.TIMEOUT), now + minute)
        state.recordRefusal("another-conversation", now + minute)
        assertEquals("The model service is busy. Tacit will retry after 12:45.",
            state.summaryProblem()?.messageAt(now, TestStrings(AppLang.EN), ZoneOffset.UTC))
        assertFalse(state.canStartSummary(now + delay, now + 15 * minute))
        val replacement = savedSummaryModel(state, model.copy(model = "other"), turnOn = true)
        assertTrue(replacement.canStartSummary(now))
        assertFalse(replacement.canStartSummary(now + delay, now + delay))
        assertFalse(state.put("enabled", false).canStartSummary(now + delay, now + delay))
    }

    @Test fun aPauseOnTheRetrySavesTheFirstSummaryAndStopsTheRound() = runBlocking {
        for ((status, category, minutes) in listOf(Triple(429, SummaryError.RATE_LIMIT, 30), Triple(529, SummaryError.SERVER, 15))) {
            checkPauseOnRetry(status, category, minutes)
        }
    }

    private suspend fun checkPauseOnRetry(status: Int, category: SummaryError, minutes: Int) {
        val sent = mutableListOf<String>()
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, body ->
            sent += body
            val content = """{"title":"展柜盘点","summary":"核对宽度。确认图纸。改用红色。周六盘点。周五复查。","points":[]}"""
            if (sent.size == 1) 200 to """{"choices":[{"finish_reason":"stop","message":{"content":${JSONObject.quote(content)}}}]}"""
            else status to "{}"
        }
        val state = JSONObject()
        val saved = mutableListOf<WrittenSummary>()
        val backoff = SummaryBackoff()
        assertEquals(1, runPhoneRound(listOf("甲", "乙").map { SummaryAttempt(it, it) }, backoff, 0, write = { (id), onPause ->
            saved += client.summarize(0, minute, "假设${id}场", onRetryPause = onPause)
            true
        }, onFailure = { _, failure ->
            assertEquals(category, failure.error)
            state.recordSummaryFailure(failure, minute)
        }))
        assertEquals(listOf(WrittenSummary("展柜盘点", "核对宽度。确认图纸。改用红色。周六盘点。", emptyList())), saved)
        assertEquals(2, sent.size)
        assertEquals((1 + minutes) * minute, state.optLong("pausedUntil"))
        assertTrue(backoff.isEmpty())
    }

    @Test fun retryTimeoutNetworkAndFormatErrorsKeepTheFirstSummaryAndContinue() = runBlocking {
        val model = SummaryModel("https://api.example.com/v1", "m", "")
        val first = "核对宽度。 确认图纸。\n改用红色。周六盘点。"
        for (retry in listOf<() -> Pair<Int, String>>(
            { throw SocketTimeoutException() }, { throw IOException("offline") }, { 200 to "{invalid" },
        )) {
            var calls = 0
            val client = SummaryClient(model) { _, _, _ -> when (++calls) {
                1 -> reply(first + "下周复查。")
                2 -> retry()
                else -> reply("定了盘点时间。")
            } }
            val saved = mutableListOf<WrittenSummary>()
            val backoff = SummaryBackoff()
            val count = runPhoneRound(listOf("甲", "乙").map { SummaryAttempt(it, it) }, backoff, 0, write = { (id), onPause ->
                saved += client.summarize(0, minute, "假设${id}场", onRetryPause = onPause)
                true
            }, onFailure = { _, failure -> throw failure })
            assertEquals(2, count)
            assertEquals(3, calls)
            assertEquals(listOf(first, "定了盘点时间。"), saved.map { it.summary })
            assertTrue(backoff.isEmpty())
        }
    }

    private suspend fun runPhoneRound(
        items: List<SummaryAttempt>, backoff: SummaryBackoff, now: Long,
        write: suspend (SummaryAttempt, (SummaryFailure) -> Unit) -> Boolean,
        onFailure: suspend (SummaryAttempt, SummaryFailure) -> Unit = { _, _ -> },
    ): Int {
        val pending = backoff.orderedReady(items, now) { it }.take(SummaryRules.PER_ROUND)
        return writePhoneSummaries(pending, backoff, { it }, active = { true }, write = write,
            onFailure = onFailure, clock = { now })
    }

    private inner class SummaryQueue(
        count: Int, private val failureFor: (Int) -> SummaryError?,
    ) {
        private val model = SummaryModel("https://api.example.com/v1", "m", "")
        private val backoff = SummaryBackoff()
        private val calls = mutableListOf<Int>()
        private val keys = (1..count).associateWith { "input-$it" }.toMutableMap()
        val saved = mutableListOf<Int>()
        private val client = SummaryClient(model) { _, _, body ->
            val prompt = JSONObject(body).getJSONArray("messages").getJSONObject(1).getString("content")
            val group = requireNotNull(Regex("展柜第([0-9]+)组").find(prompt)).groupValues[1].toInt()
            calls += group
            when (failureFor(group)) {
                SummaryError.TIMEOUT -> throw SocketTimeoutException()
                SummaryError.SERVER -> 503 to "{}"
                SummaryError.NETWORK -> throw IOException("offline")
                SummaryError.FORMAT -> 200 to "{invalid"
                null -> reply("定了盘点时间。")
                else -> error("Unexpected test failure category")
            }
        }

        fun add(vararg groups: Int) {
            for (group in groups) keys[group] = "input-$group"
        }

        fun edit(group: Int) {
            keys[group] = keys.getValue(group) + "-edited"
        }

        suspend fun round(minutes: Int): List<Int> {
            val now = minutes * minute
            backoff.prepare(model, AppLang.ZH, now)
            val items = (keys.keys - saved.toSet()).sortedDescending().map { SummaryAttempt(it.toString(), keys.getValue(it)) }
            val before = saved.size
            val written = runPhoneRound(items, backoff, now, write = { (id), onPause ->
                client.summarize(0, minute, "展柜第${id}组。", onRetryPause = onPause)
                saved += id.toInt()
                true
            })
            assertEquals(saved.size - before, written)
            return calls.toList().also { calls.clear() }
        }
    }

    private suspend fun permanentServiceFailures(error: SummaryError) {
        val queue = SummaryQueue(5) { if (it >= 4) error else null }
        assertEquals(listOf(5, 4), queue.round(0))
        assertEquals(listOf(3, 2, 1), queue.round(15))
        assertEquals(listOf(3, 2, 1), queue.saved)
        assertEquals(listOf(5, 4), queue.round(30)) // The first one-hour wait was released once.
        for (minutes in 45 until 390 step 15) assertEquals(emptyList<Int>(), queue.round(minutes))
        assertEquals(listOf(5, 4), queue.round(390))
        for (minutes in 405 until 1830 step 15) assertEquals(emptyList<Int>(), queue.round(minutes))
        assertEquals(listOf(5, 4), queue.round(1830))
        // With no intervening success, a fresh failure waits the full one hour.
        queue.add(6, 7)
        assertEquals(listOf(7, 6), queue.round(1845))
        for (minutes in 1860 until 1905 step 15) assertEquals(emptyList<Int>(), queue.round(minutes))
        assertEquals(listOf(7, 6), queue.round(1905))
    }

    @Test fun permanentTimeoutsLetThreeOtherConversationsFinishAndKeepBackoff() = runBlocking {
        permanentServiceFailures(SummaryError.TIMEOUT)
    }

    @Test fun permanentServerErrorsLetThreeOtherConversationsFinishAndKeepBackoff() = runBlocking {
        permanentServiceFailures(SummaryError.SERVER)
    }

    @Test fun permanentNetworkFailureYieldsAndBacksOffWhenTheServiceIsReachable() = runBlocking {
        val queue = SummaryQueue(5) { if (it == 5) SummaryError.NETWORK else null }
        assertEquals(listOf(5), queue.round(0))
        assertEquals(listOf(4, 3, 2, 1), queue.round(15))
        assertEquals(listOf(4, 3, 2, 1), queue.saved)
        queue.add(6)
        assertEquals(listOf(6, 5), queue.round(30))
        for (minutes in listOf(45, 60, 75)) assertEquals(emptyList<Int>(), queue.round(minutes))
        queue.add(7, 0)
        assertEquals(listOf(7, 5, 0), queue.round(90))
        assertEquals(7, queue.saved.size)
    }

    @Test fun offlineRoundsTryOneConversationAndAllCanRunAsSoonAsTheServiceRecovers() = runBlocking {
        var offline = true
        val queue = SummaryQueue(4) { if (offline) SummaryError.NETWORK else null }
        assertEquals(listOf(4), queue.round(0))
        assertEquals(listOf(3), queue.round(15))
        assertEquals(listOf(2), queue.round(30))
        assertEquals(listOf(1), queue.round(45))
        assertEquals(listOf(4), queue.round(60))
        assertTrue(queue.saved.isEmpty())
        offline = false
        // Least recently tried first: the conversation tried last goes to the end.
        assertEquals(listOf(3, 2, 1, 4), queue.round(75))
        assertEquals(4, queue.saved.size)
    }

    @Test fun oneConversationThatStaysUnreachableAfterAnOutageDoesNotStarveTheTail() = runBlocking {
        var offline = true
        val queue = SummaryQueue(4) { if (offline || it == 4) SummaryError.NETWORK else null }
        for ((minutes, group) in listOf(0 to 4, 15 to 3, 30 to 2, 45 to 1)) assertEquals(listOf(group), queue.round(minutes))
        offline = false
        assertEquals(listOf(4), queue.round(60))
        assertEquals(listOf(3, 2, 1, 4), queue.round(75))
        assertEquals(listOf(1, 2, 3), queue.saved.sorted())
        assertEquals(emptyList<Int>(), queue.round(90))
        assertEquals(listOf(4), queue.round(75 + 60))
    }

    @Test fun recoveryReleasesTwoTimedOutConversationsForTheThirdRound() = runBlocking {
        var offline = true
        val queue = SummaryQueue(5) { if (offline) SummaryError.TIMEOUT else null }
        assertEquals(listOf(5, 4), queue.round(0))
        offline = false
        assertEquals(listOf(3, 2, 1), queue.round(15))
        assertEquals(3, queue.saved.size)
        assertEquals(listOf(5, 4), queue.round(30))
        assertEquals(5, queue.saved.size)
    }

    @Test fun anotherSuccessCannotReleaseThoseConversationsTwice() = runBlocking {
        val queue = SummaryQueue(5) { if (it == 4 || it == 5) SummaryError.TIMEOUT else null }
        assertEquals(listOf(5, 4), queue.round(0))
        assertEquals(listOf(3, 2, 1), queue.round(15))
        assertEquals(listOf(5, 4), queue.round(30))
        queue.add(6)
        assertEquals(listOf(6), queue.round(45))
        assertEquals(emptyList<Int>(), queue.round(60))
        assertEquals(emptyList<Int>(), queue.round(375))
        assertEquals(listOf(5, 4), queue.round(390))
    }

    @Test fun ordinaryBackoffUsesLegacyDefaultsAndPreservesItsWaitAndCount() = runBlocking {
        var disconnected = true
        val queue = SummaryQueue(2) {
            when {
                it == 2 -> SummaryError.FORMAT
                it == 1 && disconnected -> SummaryError.NETWORK
                else -> null
            }
        }
        // An ordinary failure has the defaults for all three new fields in the in-memory record.
        assertEquals(listOf(2, 2, 1), queue.round(0))
        queue.add(3)
        assertEquals(listOf(3, 1), queue.round(15))
        assertEquals(emptyList<Int>(), queue.round(59))
        assertEquals(listOf(2, 2), queue.round(60))
        disconnected = false
        assertEquals(listOf(1), queue.round(75))
        assertEquals(emptyList<Int>(), queue.round(419))
        assertEquals(listOf(2, 2), queue.round(420))
    }

    @Test fun changingConversationContentClearsItsQueueTailMarker() = runBlocking {
        var offline = true
        val queue = SummaryQueue(4) { if (offline) SummaryError.NETWORK else null }
        assertEquals(listOf(4), queue.round(0))
        assertEquals(listOf(3), queue.round(15))
        queue.edit(4)
        offline = false
        assertEquals(listOf(4, 2, 1, 3), queue.round(30))
    }

    @Test fun onlyASuccessfulConnectionTestClearsAllConversationBackoffs() {
        val backoff = SummaryBackoff()
        val attempts = listOf(SummaryAttempt("甲", "甲"), SummaryAttempt("乙", "乙"))
        attempts.forEach { backoff.fail(it, 0) }
        var works = false
        val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, _ ->
            if (works) reply("ok") else throw IOException("offline")
        }
        assertThrows(SummaryFailure::class.java) { client.test(backoff::clearAll) }
        assertTrue(backoff.orderedReady(attempts, 0) { it }.isEmpty())
        works = true
        client.test(backoff::clearAll)
        assertTrue(backoff.isEmpty())
    }

    @Test fun plainHttpOnlyForThisPhoneOrTheHomeNetwork() {
        assertEquals("http://127.0.0.1:8080/v1/chat/completions", SummaryClient.endpointOf("http://127.0.0.1:8080/v1/"))
        assertEquals("http://192.168.1.20:11434/v1/chat/completions", SummaryClient.endpointOf("http://192.168.1.20:11434/v1"))
        assertEquals(SummaryError.ADDRESS_HTTPS,
            assertThrows(SummaryFailure::class.java) { SummaryClient.endpointOf("http://api.example.com/v1") }.error)
        assertEquals(SummaryError.ADDRESS_FORMAT,
            assertThrows(SummaryFailure::class.java) { SummaryClient.endpointOf("api.example.com/v1") }.error)
        assertEquals(SummaryError.ADDRESS_COMPONENTS,
            assertThrows(SummaryFailure::class.java) { SummaryClient.endpointOf("https://api.example.com/v1?key=test") }.error)
        assertThrows(SummaryFailure::class.java) { SummaryClient.endpointOf("ftp://example.com") }
    }

    @Test fun serviceFailuresUseTheMacWordingWithoutStatusCodes() {
        val expectations = mapOf(
            401 to "API key 没设置或无效。",
            403 to "API key 没设置或无效。",
            402 to "模型服务的额度用完了，充值或额度恢复后会自动继续。",
            404 to "模型服务拒绝了请求，请检查模型名和地址。",
            408 to "模型服务一直没有回应，请检查网络或稍后再试。",
            422 to "模型服务拒绝了请求，请检查模型名和地址。",
            429 to "请求太频繁，模型服务暂时限流，稍后会自动重试。",
            503 to "模型服务暂时出错，稍后会自动重试。",
            200 to "模型返回的内容不合格式，可以换个模型试试。",
        )
        for ((status, expected) in expectations) {
            val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "k")) { _, _, _ -> status to "{}" }
            assertEquals(expected, assertThrows(SummaryFailure::class.java) { client.test() }.error.reason(chinese))
        }
        val quota = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "k")) { _, _, _ ->
            429 to """{"error":{"code":"insufficient_quota"}}"""
        }
        assertEquals(SummaryError.QUOTA, assertThrows(SummaryFailure::class.java) { quota.test() }.error)
    }

    @Test fun networkAndTimeoutAreDistinct() {
        for ((exception, expected) in listOf(
            IOException() to "连不上模型服务，请检查网络和地址。",
            SocketTimeoutException() to "模型服务一直没有回应，请检查网络或稍后再试。",
        )) {
            val client = SummaryClient(SummaryModel("https://api.example.com/v1", "m", "")) { _, _, _ -> throw exception }
            assertEquals(expected, assertThrows(SummaryFailure::class.java) { client.test() }.error.reason(chinese))
        }
    }

    @Test fun retryableFailuresSurfaceOnlyAfterAnHourEvenWhenTheCauseChanges() {
        val start = 100 * minute
        val state = JSONObject().put("error", "服务拒绝了请求（400）")
        assertNull(state.summaryProblem())
        state.recordSummaryFailure(SummaryFailure(SummaryError.NETWORK), start)
        assertNull(state.summaryProblem()?.messageAt(start, chinese))
        state.recordSummaryFailure(SummaryFailure(SummaryError.SERVER), start + 45 * minute)
        val problem = requireNotNull(state.summaryProblem())
        assertNull(problem.messageAt(start + 60 * minute - 1, chinese))
        assertEquals(SummaryError.SERVER.reason(chinese), problem.messageAt(start + 60 * minute, chinese))
    }

    @Test fun actionableFailuresSurfaceImmediatelyAndRecoveryResetsTheFailureClock() {
        val start = 100 * minute
        val state = JSONObject()
        for (error in listOf(SummaryError.AUTH, SummaryError.QUOTA, SummaryError.CONFIG, SummaryError.REJECTED)) {
            state.recordSummaryFailure(SummaryFailure(error), start)
            assertEquals(error.reason(chinese), state.summaryProblem()?.messageAt(start, chinese))
        }
        state.recordSummaryFailure(SummaryFailure(SummaryError.RATE_LIMIT, 30 * minute), start + minute)
        assertEquals(start + 31 * minute, state.optLong("pausedUntil"))
        assertTrue(state.clearSummaryFailure())
        assertNull(state.summaryProblem())
        assertEquals(0L, state.optLong("pausedUntil"))
        state.recordSummaryFailure(SummaryFailure(SummaryError.FORMAT), start + 70 * minute)
        assertNull(state.summaryProblem()?.messageAt(start + 129 * minute, chinese))
        assertEquals(SummaryError.FORMAT.reason(chinese), state.summaryProblem()?.messageAt(start + 130 * minute, chinese))
    }

    // 2026-12-05: MiniMax turned one conversation down with 422 "input new_sensitive (1026)". Settings showed
    // "check the model name and address" for days while the connection test passed.
    @Test fun contentReviewRefusalsAreAboutTheConversationNotTheSettings() {
        // The hub runs the same samples (hub/test/llm.test.ts).
        val cases = JSONArray(File("../../schema/fixtures/model-content-refusal.json").readText())
        val model = SummaryModel("https://api.minimax.example/v1", "m", "k")
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val client = SummaryClient(model) { _, _, _ -> case.getInt("status") to case.getJSONObject("body").toString() }
            val error = assertThrows(SummaryFailure::class.java) { client.test() }.error
            assertEquals(case.getString("name"), case.getBoolean("refused"), error == SummaryError.REFUSED)
        }
    }

    @Test fun aRefusalClearsTheSettingsErrorAndIsRememberedUntilTheModelOrConversationChanges() {
        val model = SummaryModel("https://api.example.com/v1", "m", "k")
        val state = summaryModelJson(true, model)
        state.recordSummaryFailure(SummaryFailure(SummaryError.REJECTED), 100 * minute)
        val key = summaryRefusalKey(listOf("a" to null, "b" to "correction-1"))
        state.recordRefusal(key)
        assertNull(state.summaryProblem())
        assertEquals(setOf(key), state.refusedSummaries())
        assertNotEquals(key, summaryRefusalKey(listOf("a" to null, "b" to "correction-2")))
        assertNotEquals(key, summaryRefusalKey(listOf("a" to null)))
        assertEquals(setOf(key), savedSummaryModel(state, model, turnOn = false).refusedSummaries())
        assertTrue(savedSummaryModel(state, model.copy(model = "other"), turnOn = false).refusedSummaries().isEmpty())
        repeat(120) { state.recordRefusal("k$it") }
        assertEquals(100, state.refusedSummaries().size)
        assertTrue("k119" in state.refusedSummaries())
    }
}
