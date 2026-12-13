package top.jinso.tacit.ask

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.DeviceStatus
import top.jinso.tacit.ui.AudioConversationRow
import top.jinso.tacit.ui.ParticipantNameHit
import top.jinso.tacit.ui.PhoneConversationSearch
import top.jinso.tacit.ui.configuredAskModel
import java.io.File
import java.time.Instant
import java.time.ZoneId

class PhoneAskTest {
    private val zone = ZoneId.of("Asia/Taipei")
    private val start = Instant.parse("2026-12-05T16:00:00Z")
    private val viewer = SyncDestination("paper-hub", "paper-phone")
    private val computer = AskScope.Computer(viewer)

    @Test fun onlyPublicPhoneConversationsEnterTheModelPrompt() = runBlocking {
        val public = record("public", "样纸 选了灰蓝色。")
        val secret = record("private", "样纸 私密决定。", sensitivity = "private")
        val corrected = record("corrected", "样纸 原先对外。", sensitivity = "private")
        val excluded = record("excluded", "样纸 已退出整理。")
        val remote = record("remote", "样纸 其他设备的对话。", source = "mac.audio")
        val withdrawn = record("withdrawn", "样纸 最近被设成私密。")
        val all = listOf(public, secret, corrected, excluded, remote, withdrawn)
        val data = searchIndex(all, excluded = setOf(excluded.id))
        val prompts = mutableListOf<String>()
        val result = askPhone("样纸选了什么？", emptyList(), AppLang.ZH, start.atZone(zone), model = { _, prompt, _ ->
            prompts += prompt
            if (prompts.size == 1) JSONObject("""{"queries":[{"keywords":"样纸","from":"2026-12-06","to":null,"source":null}],"date_range":null}""")
            else JSONObject("""{"status":"answer","sentences":[{"text":"选了灰蓝色。","cites":[1,2]}],"queries":[]}""")
        }, search = { query -> data.askEvidence(query, zone).filterNot { it.recordId == withdrawn.id } }, stillReadable = { true })

        assertEquals(listOf(public.id), result.evidence.map(AskEvidence::recordId))
        assertEquals(listOf(AskSentence("选了灰蓝色。", listOf(1))), result.answer.sentences)
        val evidence = prompts.last()
        assertTrue(evidence.contains("[1] 2026-12-06 00:00"))
        assertTrue(evidence.contains(public.body))
        assertFalse(evidence.contains("[2]"))
        all.drop(1).forEach { assertFalse(it.id, evidence.contains(it.body)) }
        assertEquals(listOf(public.id, withdrawn.id), data.askEvidence(AskQuery("", "2026-12-06", "2026-12-06", null), zone)
            .map(AskEvidence::recordId))
    }

    @Test fun oneExtraLookupAndNoAnswerWithoutCitations() = runBlocking {
        val public = record("public", "样纸 选了灰蓝色。")
        val data = searchIndex(listOf(public))
        val lookup = mutableListOf<String>()
        val prompts = mutableListOf<String>()
        val result = askPhone("What was selected?", emptyList(), AppLang.EN, start.atZone(zone), model = { system, prompt, _ ->
            prompts += prompt
            when (prompts.size) {
                1 -> {
                    assertTrue(system.contains("Rewrite the user's question"))
                    JSONObject("""{"queries":[{"keywords":"cover","from":null,"to":null,"source":null}],"date_range":null}""")
                }
                2 -> JSONObject("""{"status":"need_more","sentences":[],"queries":[{"keywords":"样纸","from":null,"to":null,"source":null}]}""")
                3 -> {
                    assertTrue(prompt.contains("This is the last round"))
                    assertTrue(prompt.contains(public.body))
                    JSONObject("""{"status":"need_more","sentences":[{"text":"Green","cites":[99]}],"queries":[{"keywords":"unused","from":null,"to":null,"source":null}]}""")
                }
                else -> error("A fourth call is outside Ask's budget")
            }
        }, search = { query ->
            lookup += query.keywords
            data.askEvidence(query, zone)
        }, stillReadable = { true })

        assertEquals(3, prompts.size)
        assertEquals(listOf("cover", "样纸"), lookup)
        assertEquals(lookup, result.queries.map(AskQuery::keywords))
        assertEquals("not_found", result.answer.status)
    }

    @Test fun recoverInferredCompoundsOnlyWithinAnEmptyScopedLookup() = runBlocking {
        val fixtures = JSONArray(File("../../schema/fixtures/ask-compounds.json").readText())
        for (sample in fixtures.askObjects()) {
            val question = sample.getString("question")
            val body = sample.getString("body")
            val index = searchIndex(listOf(record("target", body), record("secret", body + "私密批注", "private"),
                record("unrelated", "隔壁会场的失物、道具、海报和退票都送西门。")))
            fun words(key: String) = sample.optJSONArray(key)?.let { array ->
                (0 until array.length()).map(array::getString)
            }.orEmpty()
            fun queries(key: String) = JSONArray(words(key).map { AskQuery(it, "2026-12-06", "2026-12-06", Sources.AUDIO).json() })
            var calls = 0
            val result = askPhone(question, emptyList(), AppLang.ZH, start.atZone(zone), model = { _, prompt, _ ->
                assertFalse(prompt.contains("私密批注") || prompt.contains("隔壁会场"))
                calls++
                when {
                    calls == 1 -> JSONObject().put("queries", queries("queries"))
                    calls == 2 && sample.has("more") -> JSONObject().put("status", "need_more").put("queries", queries("more"))
                    else -> JSONObject().put("status", "answer").put("sentences", JSONArray().put(AskSentence("都在西门。", listOf(1)).json()))
                }
            }, search = { index.askEvidence(it, zone) }, stillReadable = { true })
            val extra = if (sample.has("fallback")) listOf(sample.getString("fallback")) else emptyList()
            assertEquals(question, words("queries") + words("more") + extra, result.queries.map(AskQuery::keywords))
            assertTrue(result.queries.all { it.source == Sources.AUDIO && it.from == "2026-12-06" && it.to == it.from })
            assertEquals(if (sample.has("more")) 3 else 2, calls)
            if (extra.isNotEmpty()) assertEquals("原话是“我：$body”", result.answer.sentences.single().text)
            assertEquals(question, extra.isNotEmpty() || sample.optBoolean("strict"), result.evidence.isNotEmpty())
        }
    }

    @Test fun sharedLookupCases() = runBlocking {
        val fixtures = JSONArray(File("../../schema/fixtures/ask-lookups.json").readText())
        for (fixture in fixtures.askObjects()) {
            val records = buildList {
                for (group in fixture.getJSONArray("groups").askObjects()) repeat(group.getInt("count")) {
                    val text = group.getString("text").replace("【长段】", "说明".repeat(350)) + it
                    add(record(size.toString().padStart(3, '0'), text, if (group.optBoolean("private")) "private" else "normal"))
                }
            }
            val data = searchIndex(records)
            fun queries(key: String) = fixture.getJSONArray(key).let { words ->
                JSONArray((0 until words.length()).map { AskQuery(words.getString(it), "2026-12-06", "2026-12-06", Sources.AUDIO).json() })
            }
            val more = queries("more")
            val decision = fixture.has("decisionLookup")
            val answer = fixture.optString("answer", "黛青色")
            val count = fixture.getInt("count")
            val prompts = mutableListOf<String>()
            val result = askPhone(fixture.optString("question", "折页用什么颜色？"), emptyList(), AppLang.ZH, start.atZone(zone), model = { _, prompt, _ ->
                prompts += prompt
                when {
                    prompts.size == 1 -> JSONObject().put("queries", queries("queries"))
                    prompts.size == 2 && more.length() > 0 -> JSONObject().put("status", "need_more").put("queries", more)
                    prompts.size == 2 && decision -> JSONObject().put("status", "answer")
                        .put("sentences", JSONArray().put(AskSentence(fixture.optString("claim", "折页用蓝色。"), listOf(1)).json()))
                    else -> JSONObject().put("status", "answer").put("sentences", JSONArray().put(AskSentence(answer, listOf(count)).json()))
                }
            }, search = { data.askEvidence(it, zone) }, stillReadable = { true })
            if (fixture.has("checkedMore")) {
                val checked = fixture.getJSONArray("checkedMore")
                assertEquals(queries("queries").length() + checked.length(), result.queries.size)
                assertEquals((0 until checked.length()).map { checked.getString(it) },
                    result.queries.drop(queries("queries").length()).map { it.keywords })
                assertTrue(result.queries.all { it.source == Sources.AUDIO && it.from == "2026-12-06" && it.to == it.from })
            }
            if (decision) {
                assertEquals(3, prompts.size)
                assertFalse(prompts[1].contains(answer))
                assertEquals(fixture.getString("decisionLookup"), result.queries.last().keywords)
                assertEquals(2 + more.length(), result.queries.size)
                assertTrue(result.queries.all { it.source == Sources.AUDIO && it.from == "2026-12-06" && it.to == it.from })
            }
            val prompt = prompts.last()
            val expected = fixture.getJSONArray("expected")
            for (i in 0 until expected.length()) assertTrue(fixture.getString("name"), prompt.contains(expected.getString(i)))
            assertFalse(prompt.contains("私密内容"))
            assertEquals(count, Regex("""(?m)^\[\d+\] """).findAll(prompt).count())
            assertTrue(result.evidence.single().quote.contains(answer))
        }
    }

    @Test fun anEmptyAutomaticLookupCannotReuseAWithdrawnProposal() = runBlocking {
        val index = searchIndex(listOf(record("draft", "展板暂拟用蓝色。")))
        val queries = mutableListOf<AskQuery>()
        var calls = 0
        try {
            askPhone("展板用什么颜色？", emptyList(), AppLang.ZH, start.atZone(zone), model = { _, _, _ ->
                when (++calls) {
                    1 -> JSONObject().put("queries", JSONArray().put(AskQuery("展板 暂拟 蓝色", null, null, Sources.AUDIO).json()))
                    2 -> JSONObject().put("status", "answer").put("sentences", JSONArray().put(AskSentence("展板用蓝色。", listOf(1)).json()))
                    else -> error("No new evidence to send")
                }
            }, search = { query ->
                queries += query
                index.askEvidence(query, zone)
            }, stillReadable = { queries.size == 1 })
            fail("The proposal was withdrawn during the scoped lookup")
        } catch (_: AskEvidenceChanged) {
            assertEquals(listOf("展板 暂拟 蓝色", "展板"), queries.map(AskQuery::keywords))
            assertEquals(2, calls)
        }
    }

    @Test fun sevenMatchesDoNotMeanSixDeliveries() = runBlocking {
        val index = searchIndex((1..7).map { record(it.toString(), "灯塔寄出校样。") })
        var calls = 0
        val result = askPhone("灯塔一共寄了多少份校样？", emptyList(), AppLang.ZH, start.atZone(zone), model = { _, prompt, _ ->
            if (++calls == 1) {
                JSONObject("""{"queries":[{"keywords":"灯塔","from":null,"to":null,"source":null}]}""")
            } else {
                assertTrue(prompt.contains("本次只核对了部分原文"))
                JSONObject("""{"status":"answer","sentences":[{"text":"一共寄了 6 份。","cites":[1]}],"queries":[]}""")
            }
        }, search = { index.askEvidence(it, zone) }, stillReadable = { true })
        assertEquals(listOf(
            AskSentence("原话是“我：灯塔寄出校样。”", listOf(1)),
            AskSentence("本次核对了 6 条不同的原始记录，不能据此确定实际总数。", listOf(1, 2, 3)),
        ), result.answer.sentences)
    }

    @Test fun evidenceWithdrawnDuringModelCallCannotBeDisplayed() = runBlocking {
        val public = record("public", "样纸 选了灰蓝色。")
        var readable = true
        var calls = 0
        val rejected = try {
            askPhone("样纸选了什么？", emptyList(), AppLang.ZH, start.atZone(zone), model = { _, _, _ ->
                if (++calls == 1) {
                    JSONObject("""{"queries":[{"keywords":"样纸","from":null,"to":null,"source":null}],"date_range":null}""")
                } else {
                    readable = false
                    JSONObject("""{"status":"answer","sentences":[{"text":"选了灰蓝色。","cites":[1]}],"queries":[]}""")
                }
            }, search = { query -> searchIndex(listOf(public)).askEvidence(query, zone) }, stillReadable = { readable })
            false
        } catch (_: AskEvidenceChanged) {
            true
        }
        assertEquals(2, calls)
        assertTrue(rejected)
    }

    @Test fun askIsHiddenWithoutViewerOrConfiguredPhoneModel() {
        val connection = JSONObject().put("hub", viewer.hub).put("device", viewer.device)
        val noModel: JSONObject? = null
        val configured = JSONObject().put("enabled", false).put("base", "https://phone.example/v1").put("model", "paper-model")
        assertFalse(showAskButton(null, noModel.configuredAskModel() != null))
        assertFalse(showAskButton(connection.put("role", "collect").askViewer(), false))
        assertFalse(showAskButton(connection.put("role", "view").put("removed", true).askViewer(), false))
        assertTrue(showAskButton(connection.put("removed", false).askViewer(), false))
        assertTrue(showAskButton(null, configured.configuredAskModel() != null))
    }

    @Test fun computerUsesAskWithLastThreeTurnsAndLeavingClearsHistory() = runBlocking {
        val session = AskSession()
        val answer = AskReply(CheckedAskAnswer(listOf(AskSentence("蓝色。", listOf(1))), listOf(1)))
        repeat(5) { session.remember(computer, "纸样 ${it + 1}", answer) }
        assertTrue(session.phoneHistory().isEmpty())
        assertTrue(session.history(AskScope.Computer(viewer.copy(device = "new-phone"))).isEmpty())
        val before = session.history(computer)
        suspend fun send(history: List<AskTurn>, expected: List<String>) {
            askComputer("包装用什么颜色？", history, AppLang.ZH, zone) { op, body ->
                assertEquals("ask", op)
                assertEquals(setOf("question", "language", "history", "scope"), body.keys().asSequence().toSet())
                assertEquals("Asia/Taipei", body.getJSONObject("scope").getString("time_zone"))
                assertEquals("zh", body.getString("language"))
                assertEquals("包装用什么颜色？", body.getString("question"))
                assertEquals(expected, body.getJSONArray("history").askObjects().map { it.getString("question") })
                JSONObject().put("status", "not_found").put("queries", JSONArray())
            }
        }
        send(before, listOf("纸样 3", "纸样 4", "纸样 5"))
        session.clear()
        send(session.history(computer), emptyList())
    }

    @Test fun olderComputerThatRejectsTheTimeZoneScopeIsAskedAgainWithoutIt() = runBlocking {
        val bodies = mutableListOf<JSONObject>()
        val reply = askComputer("包装用什么颜色？", emptyList(), AppLang.ZH, zone) { _, body ->
            bodies += body
            if (body.has("scope")) throw DeviceStatus(400, "ask")
            JSONObject().put("status", "not_found").put("queries", JSONArray())
        }
        assertNull(reply.error)
        assertEquals(listOf(true, false), bodies.map { it.has("scope") })
        assertEquals(setOf("question", "language", "history"), bodies[1].keys().asSequence().toSet())

        bodies.clear()
        val refused = runCatching {
            askComputer("包装用什么颜色？", emptyList(), AppLang.ZH, zone) { _, body ->
                bodies += body
                throw DeviceStatus(403, "ask")
            }
        }.exceptionOrNull()
        assertEquals(403, (refused as DeviceStatus).status)
        assertEquals(1, bodies.size)
    }

    @Test fun completeStatisticsAreLocalAndIgnoreThePromptSizeLimit() = runBlocking {
        val now = Instant.parse("2026-12-07T04:00:00Z").atZone(zone)
        val base = Instant.parse("2026-12-06T15:58:35Z").toEpochMilli()
        val records = (0..30).map { i ->
            val ms = base + (if (i == 30) 95 else 2 * i) * 1000
            record("r$i", if (i == 0 || i == 30) "竹篮" else "纸样").copy(start = ms, end = ms + 30_000)
        }
        val index = searchIndex(records + listOf(record("omitted", "竹篮"), record("private", "竹篮", "private")),
            excluded = setOf("omitted")).copy(names = mapOf(records[30].id to
                listOf(ParticipantNameHit(0, "乔小弦", "乔小弦：竹篮", "named"))))
        val fixtures = JSONArray(File("../../schema/fixtures/ask-statistics.json").readText())
        for (example in fixtures.askObjects()) {
            val question = example.getString("question")
            val request = statisticQuery(question, now.toLocalDate(), example.has("history"))
            if (example.optBoolean("fallback")) {
                assertNull(question, request)
                continue
            }
            val language = if (example.optString("language") == "en") AppLang.EN else AppLang.ZH
            val rows = index.askEvidence(checkNotNull(request).query, zone, statisticKind = request.kind)
            val result = phoneStatistics(request, language, now, rows) { true }
            val sentence = result.answer.sentences.single()
            assertTrue("$question / ${sentence.text}", sentence.text.contains(example.getString("result")))
            assertEquals(result.evidence.map { it.n }, sentence.cites)
            val expected = listOf("first", "last").filter { example.has(it) }.map { records[example.getInt(it)].id }
            assertEquals(question, expected, result.evidence.map { it.recordId })
        }
    }

    @Test fun crossingAudioContributesOnlyTimeAndNeverWidensModelEvidence() = runBlocking {
        val now = Instant.parse("2026-12-07T04:00:00Z").atZone(zone)
        val midnight = now.toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli()
        val crossing = record("visible", "竹篮越界").copy(start = midnight - 10_000, end = midnight + 20_000)
        val index = searchIndex(listOf(crossing, crossing.copy(id = "touch", end = midnight),
            crossing.copy(id = "excluded", end = midnight + 30_000),
            crossing.copy(id = "private", end = midnight + 40_000, sensitivity = "private")), setOf("excluded"))
        val request = checkNotNull(statisticQuery("今天关于竹篮的录音总时长？", now.toLocalDate(), false))
        val rows = index.askEvidence(request.query, zone, statisticKind = request.kind)
        val result = phoneStatistics(request, AppLang.ZH, now, rows) { true }
        assertTrue(result.answer.sentences.single().text.contains("合计 20 秒"))
        assertEquals(crossing.id, result.evidence.single().recordId)
        assertEquals("", result.evidence.single().quote)
        assertEquals("", result.evidence.single().title)
        assertTrue(index.askEvidence(request.query, zone).none())
        for (kind in listOf("count", "first", "last")) {
            assertTrue(index.askEvidence(request.query, zone, statisticKind = kind).none())
        }
    }

    @Test fun participantNamesAreLocalAndAnUncitedRenameInvalidatesTheTotal() = runBlocking {
        val now = start.atZone(zone)
        val rows = listOf("a", "b", "c", "hidden", "excluded", "private").map { id ->
            record(id, "纸鸢装好了。", if (id == "private") "private" else "normal")
        }
        val names = rows.associate { row ->
            val revision = if (row.id == "hidden") null else "named-" + row.id
            row.id to listOf(ParticipantNameHit(0, "乔小弦", "乔小弦：纸鸢装好了。", revision))
        }
        val index = searchIndex(rows, setOf("excluded")).copy(names = names)
        val request = checkNotNull(statisticQuery("关于“乔小弦 纸鸢”的录音有几条？", now.toLocalDate(), false))
        val matches = index.askEvidence(request.query, zone, statisticKind = request.kind)
        assertTrue(index.askEvidence(request.query, zone).none())
        val original = rows.associate { it.id to listOf("named-" + it.id) }
        fun readable(inputs: List<AskInputVersion>, aliases: Map<String, List<String>>) =
            inputs.all { it.current(index.versions, aliases) }
        val reply = phoneStatistics(request, AppLang.ZH, now, matches) { readable(it, original) }
        assertTrue(reply.answer.sentences.single().text.contains("共 3 条"))
        assertEquals(listOf("a", "c"), reply.evidence.map { it.recordId })
        val changed = original + ("b" to listOf("renamed"))
        for (citation in reply.evidence) {
            assertFalse(readable(checkNotNull(citation.statisticInputs), changed))
        }
        try {
            phoneStatistics(request, AppLang.ZH, now, matches) { readable(it, original - "b") }
            fail("A removed name from an uncited recording must withdraw the answer")
        } catch (_: AskEvidenceChanged) { }
    }

    @Test fun statisticsRevalidateAllRootsAndRefuseToGuessMissingDurations() = runBlocking {
        val now = start.atZone(zone)
        val index = searchIndex(listOf(record("a", "新样"), record("b", "打样"), record("c", "旧样")))
        val request = checkNotNull(statisticQuery("录音总时长", now.toLocalDate(), false))
        val rows = index.askEvidence(request.query, zone, statisticKind = request.kind)
        val result = phoneStatistics(request, AppLang.ZH, now, rows) { true }
        assertTrue(result.answer.sentences.single().text.contains("无法计算总时长"))
        try {
            phoneStatistics(request, AppLang.ZH, now, rows) { items -> items.none { it.recordId == "b" } }
            fail("A withdrawn uncited middle recording still affects the statistics")
        } catch (_: AskEvidenceChanged) { }
    }

    private fun record(id: String, body: String, sensitivity: String = "normal", source: String = Sources.AUDIO) =
        HistoryRecord(id, source, "纸样展", body, start.toEpochMilli(), null, null, sensitivity, null, 0)

    private fun searchIndex(records: List<HistoryRecord>, excluded: Set<String> = emptySet()) =
        PhoneConversationSearch(
            records.map { AudioConversationRow(it.id, it.start, listOf(it), it.sensitivity == "private") },
            records.associate { it.id to listOf(TranscriptLine("我", it.body)) },
            emptyList(), excluded, versions = records.associate { it.id to it.id },
        )
}
