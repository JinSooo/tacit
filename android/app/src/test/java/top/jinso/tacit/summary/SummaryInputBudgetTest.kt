package top.jinso.tacit.summary

import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.i18n.AppLang
import java.util.Locale

class SummaryInputBudgetTest {
    @Test fun numberedSummaryInputsKeepTheBaselineBudgetAndCoverage() {
        // Only the hub adds known names, using project and speaker records unavailable to phone summaries.
        // Request counts and system + user characters measured at f50e0f5d^1.
        val scenarios = listOf(
            listOf(30, 16, 3, 1, 10766),
            listOf(60, 16, 3, 1, 20546),
            listOf(60, 16, 8, 1, 17606),
            listOf(90, 16, 3, 3, 32572),
            listOf(150, 24, 4, 4, 68194),
            listOf(240, 20, 3, 5, 98956),
        )
        val failures = mutableListOf<String>()
        for ((minutes, chars, run, baselineCalls, baselineChars) in scenarios) {
            var count = 0
            val turns = (0 until minutes * 60 step 30).flatMap { second ->
                val body = (0 until 30 step 4).joinToString("\n") { offset ->
                    val time = second + offset
                    val clock = "%02d:%02d:%02d".format(Locale.ROOT, 9 + time / 3600, time / 60 % 60, time % 60)
                    val speaker = if (count / run % 2 == 0) "我" else "对方 1"
                    val text = ("第${count++}句" + "核对样品清单和入库顺序再确认到货时间".repeat(3)).take(chars - 1) + "。"
                    "[$clock] $speaker：$text"
                }
                val start = second * 1000L
                val record = HistoryRecord("fixture-$second", "android.audio", "对话", body, start, start + 30_000, null, "normal", null, 0)
                summaryTurns(record, null, body)
            }
            val seen = mutableSetOf<String>()
            val utterance = Regex("第([0-9]+)句")
            var calls = 0
            var input = 0
            val client = SummaryClient(SummaryModel("https://api.example.com/v1", "fixture", ""), AppLang.ZH) { _, _, request ->
                calls++
                val messages = JSONObject(request).getJSONArray("messages")
                val prompt = messages.getJSONObject(1).getString("content")
                input += prompt.length + messages.getJSONObject(0).getString("content").length
                utterance.findAll(prompt).forEach { seen += it.groupValues[1] }
                val json = JSONObject.quote("""{"title":"盘点","summary":"核对了清单。","points":[]}""")
                200 to """{"choices":[{"finish_reason":"stop","message":{"content":$json}}]}"""
            }
            client.summarize(0, minutes * 60_000L, summaryChunks(turns)) {}
            val metrics = "$minutes min, $chars chars, run $run: $calls calls, $input input chars, ${seen.size} covered"
            println("BUDGET $metrics")
            if (calls != baselineCalls || seen.size != count || input * 100 > baselineChars * 115) failures += metrics
        }
        assertTrue(failures.joinToString("\n"), failures.isEmpty())
    }
}
