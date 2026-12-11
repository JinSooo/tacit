package top.jinso.tacit.wechat

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.weChatPairing
import top.jinso.tacit.i18n.fixture
import java.time.Instant
import java.time.ZoneId

class WeChatForwardTest {
    private val fixture = JSONObject(fixture("schema/fixtures/wechat-forward.json").readText())
    private val zone = ZoneId.of("Asia/Shanghai")

    private fun examples(group: String): List<JSONObject> =
        fixture.getJSONArray(group).let { cases -> List(cases.length(), cases::getJSONObject) }

    @Test fun parsesSharedExamples() {
        for (example in examples("parse")) {
            val id = example.getString("id")
            val parsed = parseWeChatTranscript(example.getString("text"), ZoneId.of(example.getString("zone")))
            if (example.optString("error") == "not_chat") {
                assertNull(id, parsed)
                continue
            }
            assertNotNull(id, parsed)
            val messages = example.getJSONArray("messages")
            assertEquals(id, messages.length(), parsed!!.size)
            parsed.forEachIndexed { i, message ->
                val expected = messages.getJSONObject(i)
                assertEquals(id, expected.getString("sender"), message.sender)
                assertEquals(id, expected.getString("body"), message.body)
                assertEquals(id, Instant.parse(expected.getString("instant")), message.time.toInstant())
            }
        }
    }

    @Test fun skipsOnlyMediaInSharedExamples() {
        for (example in examples("skip")) {
            val body = example.getString("body")
            assertEquals(body, example.getBoolean("skip"), skipWeChatMedia(body))
        }
    }

    @Test fun stableReferencesMatchSharedExamples() {
        for (example in examples("source_ref")) {
            assertEquals(example.getString("expected"), weChatSourceRef(
                example.getString("chat"), example.getString("sender"), example.getInt("from_me") == 1,
                example.getString("minute"), example.getString("body"), example.getInt("occurrence"),
            ))
        }
    }

    @Test fun mapsFieldsAndRepeatedMessagesAndCountsSkippedMedia() {
        val transcript = buildString {
            append("·甲\n2026年2月3日 01:02\n　你好　\n\n")
            append("·乙\n2026年2月3日 01:02\n[图片] 样图.jpg\n\n")
            append("·甲\n2026年2月3日 01:02\n你好\n\n")
            append("·乙\n2026年2月3日 01:03\n[破涕为笑]\n\n")
            append("·丙\n2026年2月3日 01:04\n收到了")
        }
        val batch = WeChatBatch(parseWeChatTranscript(transcript, zone)!!)
        val records = batch.records("小组", setOf("乙"))
        assertEquals(listOf("甲", "乙", "丙"), batch.speakers)
        assertEquals(1, batch.skipped)
        assertEquals(4, records.size)
        val first = records.first().draft
        assertEquals("android.wechat", first.source)
        assertEquals("微信 · 小组 · 甲", first.title)
        assertEquals("你好", first.body)
        assertEquals(Instant.parse("2026-02-02T17:02:00Z").toEpochMilli(), first.start)
        assertNull(first.end)
        assertEquals("com.tencent.mm", first.app)
        assertEquals("小组", first.chat)
        assertEquals("file", first.method)
        assertFalse(first.private)
        assertEquals(mapOf("sender" to "甲", "from_me" to 0, "group" to 1, "import" to "forward"), first.extra)
        assertEquals(examples("source_ref")[0].getString("expected"), first.sourceRef)
        assertEquals(examples("source_ref")[2].getString("expected"), records[1].draft.sourceRef)
        val mine = records[2].draft
        assertEquals("微信 · 小组 · 我", mine.title)
        assertEquals(mapOf("sender" to "我", "from_me" to 1, "group" to 1, "import" to "forward"), mine.extra)
        assertEquals("[破涕为笑]", mine.body)
        assertEquals(1, batch.records("甲", emptySet()).first().draft.extra["group"])
        assertEquals(0, batch.records("小组", setOf("甲", "乙")).first().draft.extra["group"])
        assertEquals("微信 · 甲 · 乙", weChatTitleForStorage("微信 ·  甲　· 乙"))
        val title = weChatTitleForStorage("微信 · " + "甲".repeat(192) + "👨‍👩‍👧‍👦" + "乙".repeat(10))
        assertEquals("微信 · " + "甲".repeat(192) + "…", title)
    }

    @Test fun directChatWithADifferentContactLabelStaysDirect() {
        val batch = WeChatBatch(parseWeChatTranscript("·甲\n2026年2月3日 01:02\n样品已签收", zone)!!)
        val record = batch.records("甲的备注", emptySet()).single().draft
        assertEquals("甲的备注", record.chat)
        assertEquals(0, record.extra["group"])
    }

    @Test fun asksWhoOnlyWithoutKnownOwnerAndUnknownNamesRemain() {
        val names = listOf("甲", "乙", "丙")
        val initial = WeChatMemory()
        assertTrue(initial.asksWho(names))
        val memory = initial.withOwnerChoice(names, WeChatOwnerChoice("乙"))
        assertEquals(setOf("乙"), memory.knownOwners(names))
        assertFalse(memory.asksWho(listOf("乙", "丁")))
        assertFalse(memory.asksWho(listOf("甲", "丙")))
        assertTrue(memory.asksWho(listOf("甲", "丁")))
        val nobody = memory.withOwnerChoice(listOf("甲", "丁"), WeChatOwnerChoice(null))
        assertFalse(nobody.asksWho(listOf("甲", "丁")))
        val secondOwner = nobody.withOwnerChoice(listOf("戊", "己"), WeChatOwnerChoice("戊"))
        assertEquals(setOf("乙", "戊"), secondOwner.knownOwners(listOf("甲", "乙", "戊")))
        assertEquals(secondOwner, WeChatMemory.decode(secondOwner.json().toString()))
        assertFalse(secondOwner.json().toString().contains("戊"))
    }

    @Test fun matchesChatByOverlapRecencyAndExactSingletonOnly() {
        val group = setOf("甲", "乙", "丙")
        val other = setOf("甲", "乙", "丁")
        val memory = WeChatMemory().rememberChat(null, group, "旧组", 1)
            .rememberChat(null, other, "新组", 2)
        assertNull(memory.matchingChat(emptySet()))
        assertNull(memory.matchingChat(setOf("甲")))
        assertNull(memory.matchingChat(setOf("甲", "戊")))
        assertNull(memory.matchingChat(setOf("甲", "乙", "戊", "己", "庚")))
        assertEquals("旧组", memory.matchingChat(group)?.name)
        val batch = setOf("甲", "乙", "戊", "己")
        val matched = memory.matchingChat(batch)
        assertEquals("新组", matched?.name)
        val updated = memory.rememberChat(matched, batch, matched!!.name, 3)
            .rememberChat(null, setOf("甲"), "单聊", 4)
        assertEquals("新组", updated.matchingChat(setOf("丁", "戊"))?.name)
        assertEquals("单聊", updated.matchingChat(setOf("甲"))?.name)
        assertEquals("新组", updated.matchingChat(setOf("甲", "乙"))?.name)
    }

    @Test fun neverOpensTheShareWithoutAnUploadDestination() {
        var opens = 0
        val connection = JSONObject().put("hub", "fixture-hub").put("device", "fixture-phone")
        fun open(destination: SyncDestination) = destination.also { opens++ }
        assertNull(readWeChatShare(weChatPairing(null), ::open))
        assertNull(readWeChatShare(weChatPairing(connection.put("removed", true)), ::open))
        assertNull(readWeChatShare(weChatPairing(connection.put("removed", false).put("role", "agent")), ::open))
        assertEquals(0, opens)
        val expected = SyncDestination("fixture-hub", "fixture-phone")
        assertEquals(expected, readWeChatShare(weChatPairing(connection.put("role", "view")), ::open))
        connection.remove("role")
        assertEquals(expected, readWeChatShare(weChatPairing(connection), ::open))
        assertEquals(2, opens)
    }

    // Found on the emulator: after picking "me", the suggested group name still listed the user first.
    @Test fun suggestedChatNameLeavesOutTheUser() {
        val speakers = listOf("甲", "乙", "丙")
        assertEquals(listOf("乙", "丙"), chatNameSpeakers(speakers, setOf("乙", "丙")))
        assertEquals(listOf("乙"), chatNameSpeakers(speakers, setOf("乙")))
        assertEquals(listOf("甲"), chatNameSpeakers(listOf("甲"), emptySet()))
    }

    // 2026-12-11: the phone asked for the chat name on every first import; the Hub now names it from window reads.
    @Test fun hubMatchFillsTheChatAndOnlyAnUnambiguousOwner() {
        val messages = parseWeChatTranscript(
            "·Grove Zhou\n2026/12/10 10:56\n温室三号棚的滴灌管今天换好了\n\n·Sample Me\n2026/12/10 11:00\n排班表发群里了\n\n" +
                "·Hehe\n2026/12/10 11:01\n收到\n", ZoneId.of("Asia/Shanghai"),
        )!!
        val form = WeChatShareState.Form(SyncDestination("fixture-hub", "fixture-phone"), WeChatBatch(messages), WeChatMemory())
        assertTrue(form.asksWho)
        val match = WeChatChatMatch.decode(JSONObject(
            """{"chat":"合成苗圃群","speakers":{"Grove Zhou":"other","Sample Me":"me","Hehe":"other","Elsewhere":"maybe"}}""",
        ))
        assertEquals(mapOf("Grove Zhou" to false, "Sample Me" to true, "Hehe" to false), match.speakers)
        val filled = form.withHubMatch(match)
        assertEquals(WeChatOwnerChoice("Sample Me"), filled.choice)
        assertEquals("合成苗圃群", filled.hubChat)
        assertTrue(filled.asksName)

        val nobody = form.withHubMatch(WeChatChatMatch("合成苗圃群", messages.associate { it.sender to false }))
        assertEquals(WeChatOwnerChoice(null), nobody.choice)
        val unplaced = form.withHubMatch(WeChatChatMatch.decode(JSONObject("""{"chat":null,"speakers":{"Grove Zhou":"other"}}""")))
        assertNull(unplaced.choice)
        assertNull(unplaced.hubChat)
        val answered = form.copy(choice = WeChatOwnerChoice("Hehe")).withHubMatch(match)
        assertEquals(WeChatOwnerChoice("Hehe"), answered.choice)
    }
}
