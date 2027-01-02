package top.jinso.tacit.audio

import java.io.File
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import kotlin.math.sqrt

class FamiliarVoiceTest {
    @Test fun directoryKeepsNamesDistinctAndFiltersByName() {
        val cases = JSONObject(File("../../schema/fixtures/speaker-recognition.json").readText()).getJSONObject("directory")
        assertEquals(cases.getInt("searchStartsAt"), FamiliarVoice.searchStartsAt)
        val names = cases.getJSONArray("namesNewestFirst")
        val rows = (0 until names.length()).map { VoiceRow(it.toString(), names.getString(it), 0, null) }
        val queries = cases.getJSONArray("queries")
        for (i in 0 until queries.length()) {
            val test = queries.getJSONObject(i)
            val actual = FamiliarVoice.directory(rows, test.getString("query"))
            val expected = test.getJSONArray("indices")
            assertEquals((0 until expected.length()).map { group ->
                val ids = expected.getJSONArray(group)
                (0 until ids.length()).map { ids.getInt(it) }
            }, actual.values.map { group -> group.map { it.id.toInt() } })
        }
    }

    private fun voice(score: Double) = FloatArray(512).apply {
        this[0] = score.toFloat()
        this[1] = sqrt(1 - score * score).toFloat()
    }
    private fun entry(id: Int, score: Double) = VoiceEntry(id.toString(), "test", "1", 0, 0, "test$id", voice(score))

    @Test fun sharedVoiceRules() {
        val rules = JSONObject(File("../../schema/fixtures/speaker-recognition.json").readText())
        for (item in rules.getJSONArray("selection").objects()) {
            val frames = item.getJSONArray("frames")
            val actual = FamiliarVoice.selection(item.getInt("anchor"), List(frames.length(), frames::getInt))
            val expected = item.getJSONArray("indices")
            assertEquals(item.getString("case"), List(expected.length(), expected::getInt), actual.map { it.first })
            assertEquals(item.getInt("count"), actual.sumOf { it.second })
        }
        for (item in rules.getJSONArray("matches").objects()) {
            val scores = item.getJSONArray("scores")
            val rows = List(scores.length()) { entry(it, scores.getDouble(it)) }
            val match = FamiliarVoice.closest(voice(1.0), rows)
            assertEquals(item.getString("case"), if (item.isNull("best")) null else item.getInt("best"), match?.id?.toInt())
        }
        val best = entry(1, 0.76)
        assertSame(best, FamiliarVoice.closest(voice(1.0), listOf(entry(1, 0.74), best)))
        assertNull(FamiliarVoice.closest(FloatArray(512) { Float.NaN }, listOf(best)))
    }

    @Test fun heldOrRenumberedSpeechIsNotEligible() {
        val original = "对方 2：合成甲\n对方 2：合成乙"
        val audio = (0..1).associateWith { i ->
            RetainedUtterance(TranscriptAudio("test", "clip", i, i * 48000, (i + 1) * 48000), null,
                processingExpiresAt = 800L)
        }
        val detail = TranscriptDetail(original, audio)
        assertEquals(6, FamiliarVoice.source("test", original, detail, 0, 799L)?.seconds)
        assertNull(FamiliarVoice.source("test", original, detail, 0, 800L))
        assertNull(FamiliarVoice.source("test", original, detail.copy(body = original.replaceFirst("对方 2", "我")), 0, 0))
        assertNull(FamiliarVoice.source("test", original, detail.copy(audio = audio - 1), 0, 0))
    }
}
