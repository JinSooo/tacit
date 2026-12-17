package top.jinso.tacit.ui

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.ask.AskContract
import top.jinso.tacit.ask.AskQuery
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.sources.Sources
import java.io.File
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

class ConversationSearchTest {
    private val zone = ZoneId.of("Asia/Taipei")

    @Test fun `paired citations locate the unique original excerpt without guessing a repeated position`() {
        val cases = JSONArray(File("../../schema/fixtures/citation-focus.json").readText())
        for (index in 0 until cases.length()) {
            val sample = cases.getJSONObject(index)
            val body = sample.getString("body")
            val range = AskContract.citationRange(body, sample.getString("quote"))
            assertEquals(if (sample.isNull("match")) null else sample.getString("match"), range?.let { body.substring(it) })
        }
    }

    @Test fun `phone citation follows the source sentence through filler removal and paragraph joining`() {
        val clip = record("clip", "2026-12-05T16:10:00Z",
            "[10:00:00] 我：嗯。\n[10:00:01] 我：先准备。\n[10:00:05] 我：定稿改用墨绿。")
        val index = search(listOf(scene("scene", clip)), listOf(clip)).copy(versions = mapOf(clip.id to clip.id))
        val evidence = index.askEvidence(AskQuery("墨绿", null, null, null), zone).single()
        assertEquals(ConversationSearchTarget(clip.id, "", 2, clip.id), evidence.phoneTarget(clip))
        assertNull(evidence.phoneTarget(clip.copy(id = "new")))
        assertNull(evidence.phoneTarget(clip.copy(sensitivity = "private")))
        assertNull(evidence.copy(quote = "…已撤回…").phoneTarget(clip)?.lineIndex)
    }

    @Test fun `search groups by local date and shows the first Chinese match with a count per conversation`() {
        val older = record("older", "2026-12-05T15:50:00Z", "我：把纸风车放在窗边。")
        val first = record("first", "2026-12-05T16:10:00Z", "我：这次做一个蓝色纸风车。\n对方 1：纸风车可以转。")
        val second = record("second", "2026-12-05T16:11:00Z", "我：带上纸风车。")
        val recent = record("recent", "2026-12-06T02:00:00Z", "我：纸风车试好了。")
        val summary = ConversationSummary("summary", listOf(recent.id), recent.start, recent.start, "试转成功", "", emptyList())
        val search = search(
            listOf(scene("older-scene", older), scene("multi", second, first), scene("recent-scene", recent)),
            listOf(older, first, second, recent), listOf(summary),
        )

        val days = search.find("纸风车", zone)

        assertEquals(listOf(LocalDate.parse("2026-12-06"), LocalDate.parse("2026-12-05")), days.map { it.date })
        val (recentHit, multiHit) = days.first().hits
        assertEquals(listOf("recent-scene", "multi"), days.first().hits.map { it.conversation.conversationId })
        assertEquals("试转成功", recentHit.title)
        assertEquals("这次做一个蓝色纸风车。", multiHit.title)
        assertEquals(3, multiHit.count)
        assertEquals(ConversationSearchTarget(first.id, "纸风车"), multiHit.target)
        assertEquals(1, days.last().hits.single().count)
        assertEquals("纸风车", multiHit.snippet.text.substring(multiHit.snippet.highlight))
        val highlights = multiHit.conversation.records.map { part ->
            part.id to transcriptHighlights(search.turns.getValue(part.id), multiHit.target.query)
        }
        assertEquals(
            listOf(first.id to mapOf(0 to listOf(7..9), 1 to listOf(0..2)), second.id to mapOf(0 to listOf(2..4))),
            highlights,
        )
        assertEquals(multiHit.count, highlights.sumOf { (_, ranges) -> ranges.values.sumOf { it.size } })
    }

    @Test fun `corrected transcript paragraphs highlight every literal match in reading order`() {
        val body = "我：纸风车和纸风车。\n\n对方 1：再试纸风车。"
        val corrected = phoneSearchTurns("我：旧的说法。", body)

        val highlights = transcriptHighlights(corrected, "纸风车")

        assertEquals(listOf(0, 1), highlights.keys.toList())
        assertEquals(listOf(0..2, 4..6), highlights.getValue(0))
        assertEquals(listOf(2..4), highlights.getValue(1))
    }

    @Test fun `a line correction is searched sentence by sentence like the detail page`() {
        // A corrected line keeps the transcript's clock and speaker lines; reading it as one blank-line paragraph
        // once made the search title "[10:00:05] 我：…" with the raw speaker label.
        val original = record("walk", "2026-12-06T02:00:00Z",
            "[10:00:01] 我：我们先走一遍纸灯展的布置。\n[10:00:03] 对方 1：入口的牌子要往左挪半步。\n[10:00:05] 我：第一张桌子只放三种样纸。")
        val corrected = original.body.replace("只放三种样纸", "只放粗纹、薄棉和半透明三种样纸")
        val turns = phoneSearchTurns(original.body, corrected)

        assertEquals(listOf("我", "对方 1", "我"), turns.map { it.speaker })
        val search = PhoneConversationSearch(
            phoneConversationRows(listOf(scene("walk-scene", original)), mapOf(original.id to original)),
            mapOf(original.id to turns), emptyList(), emptySet(),
        )
        val hit = search.find("样纸", zone).single().hits.single()
        assertEquals("第一张桌子只放粗纹、薄棉和半透明三种样纸。", hit.title)
        assertEquals("第一张桌子只放粗纹、薄棉和半透明三种样纸。", hit.snippet.text)
    }

    @Test fun `phrase matching preserves original offsets and treats punctuation literally`() {
        val text = "Earlier in this invented scene, we tested the CAFÉ 50%_Kit's label by the window before packing it away."
        val turns = listOf(TranscriptLine("我", "Read the label."), TranscriptLine("对方 1", text))
        val phrase = "café 50%_kit's"

        val match = transcriptMatches(turns, phrase).single()
        val snippet = conversationSnippet(text, match.range)

        assertEquals(1, match.paragraph)
        assertEquals("CAFÉ 50%_Kit's", text.substring(match.range))
        assertEquals("CAFÉ 50%_Kit's", snippet.text.substring(snippet.highlight))
        assertEquals("…tested the CAFÉ 50%_Kit's label by the window before packing it away.", snippet.text)
        val cut = conversationSnippet("She said the harbormaster kept every photograph of the old breakwater in a tin box under the stairs for decades until the flood.", 37..41)
        assertEquals("…kept every photograph of the old breakwater in a tin box under the stairs for decades until the…", cut.text)
        assertEquals("photo", cut.text.substring(cut.highlight))
        val cjk = conversationSnippet("我们上周把老码头那张浮标照片重新扫描了一遍，颜色比原来准。", 12..13)
        assertEquals("照片", cjk.text.substring(cjk.highlight))
        assertTrue(cjk.text.startsWith("我们上周"))
        // Dropping the one word that fits left a result that began with "…浏览器" (found on 2026-12-17).
        assertEquals("在 Safari 浏览器里核对展签的尺寸。", conversationSnippet("在 Safari 浏览器里核对展签的尺寸。", 15..16).text)
        assertTrue(transcriptMatches(turns, "50% Kit").none())
        for (literal in listOf("%", "_", "'")) assertEquals(literal, text.substring(transcriptMatches(turns, literal).single().range))
        val repeated = listOf(TranscriptLine("我", "KIT's kit's KiT's"))
        assertEquals(mapOf(0 to listOf(0..4, 6..10, 12..16)), transcriptHighlights(repeated, "kit's"))
    }

    @Test fun `a local transcript stays searchable without retained audio metadata`() {
        val record = record("orphan", "2026-12-06T02:00:00Z", "我：The paper kite is ready.")
        val search = search(emptyList(), listOf(record))
        val hit = search.find("  PAPER kite  ", zone).single().hits.single()

        assertEquals(listOf(record), hit.conversation.records)
        assertEquals("The paper kite is ready.", hit.title)
        assertEquals("paper kite", hit.snippet.text.substring(hit.snippet.highlight))
        assertTrue(search.find("  ", zone).isEmpty())
    }

    @Test fun `each privacy row counts only the matches visible when opened`() {
        val first = record("first", "2026-12-06T02:00:00Z", "我：放好纸风车。对了，纸风车是蓝色的。")
            .copy(sensitivity = "private")
        val second = record("second", "2026-12-06T02:01:00Z", "我：拿起纸风车。")
        val summary = ConversationSummary("summary", listOf(second.id), second.start, second.start, "试转纸风车", "", emptyList())
        val search = search(listOf(scene("mixed", first, second)), listOf(first, second), listOf(summary))

        val hits = search.find("纸风车", zone).single().hits
        assertEquals(listOf("mixed:normal", "mixed:private"), hits.map { it.conversation.key })
        val (normalHit, privateHit) = hits
        assertEquals(listOf(false, true), hits.map { it.conversation.private })
        assertEquals(listOf(1, 2), hits.map { it.count })
        assertEquals("试转纸风车", normalHit.title)
        assertEquals("对了，纸风车是蓝色的。", privateHit.title)
        assertEquals(listOf(second), normalHit.conversation.records)
        assertEquals(listOf(first), privateHit.conversation.records)
        assertEquals(listOf(second.id, first.id), hits.map { it.target.recordId })
        for (hit in hits) {
            val visibleMatches = hit.conversation.records.sumOf { part ->
                transcriptHighlights(search.turns.getValue(part.id), hit.target.query).values.sumOf { it.size }
            }
            assertEquals(visibleMatches, hit.count)
        }
        assertEquals(listOf(first.id), search.find("蓝色", zone).single().hits.map { it.target.recordId })
    }

    private fun record(id: String, time: String, body: String) =
        HistoryRecord(id, Sources.AUDIO, "对话", body, Instant.parse(time).toEpochMilli(), null, null, "normal", null, 0)

    private fun scene(id: String, vararg records: HistoryRecord) =
        AudioConversation(id, records.minOf { it.start }, records.maxOf { it.start }, emptyList(), records.map { it.id })

    private fun search(scenes: List<AudioConversation>, records: List<HistoryRecord>, summaries: List<ConversationSummary> = emptyList()) =
        PhoneConversationSearch(
            phoneConversationRows(scenes, records.associateBy { it.id }),
            records.associate { it.id to readableTranscriptTurns(it.body).map { turn -> turn.line } },
            summaries, emptySet(),
        )
}
