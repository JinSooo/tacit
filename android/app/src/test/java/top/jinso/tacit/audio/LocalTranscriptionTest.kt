package top.jinso.tacit.audio

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.summary.MandarinReadings
import java.io.File

class LocalTranscriptionTest {
    private val readings = MandarinReadings(File("../../hub/src/data/mandarin-readings.tsv").readLines())
    private val fixture = JSONObject(File("../../schema/fixtures/transcription-quality.json").readText())

    @Test fun fullAndCompactWeightsStayReadyAcrossUpgrades() {
        val weights = LocalTranscription.resources.single { it.path == "model.safetensors" }
        for (row in fixture.getJSONArray("preciseWeights").objects()) {
            assertEquals(row.getBoolean("accepted"), weights.acceptsSize(row.getLong("bytes")))
        }
    }

    @Test fun oldSettingsStayFastAndCloudCannotActivateALocalUpgrade() {
        for (row in fixture.getJSONArray("choices").objects()) {
            val settings = TranscriptionSettings.fromVault(row)
            val restored = TranscriptionSettings.fromVault(settings.vaultJson())
            assertEquals(row.getString("android"), if (restored.precise) "precise" else "fast")
        }
        assertFalse(TranscriptionSettings.fromVault(JSONObject()).precise)
        assertTrue(TranscriptionSettings(quality = "precise").copy(cloud = true).copy(cloud = false).precise)
    }

    @Test fun useLiteralNamesOnlyAndKeepSentenceCoordinates() {
        for (row in fixture.getJSONArray("terms").objects()) {
            val input = row.getJSONArray("input")
            assertEquals(row.getString("prompt"), LocalTranscription.prompt(List(input.length()) { input.getString(it) }))
        }
        for (row in fixture.getJSONArray("text").objects()) {
            assertEquals(row.opt("output") as? String, LocalTranscription.line(row.getString("input")))
        }
        assertEquals("", LocalTranscription.prompt(listOf("sk-" + "x".repeat(21))))
        assertEquals(24, LocalTranscription.prompt(List(100) { "Term$it" }).split(", ").size)
    }

    @Test fun unrelatedTermsCannotBiasOverlappingSpeech() {
        for (row in fixture.getJSONArray("context").objects()) {
            val input = row.getJSONArray("input")
            val output = row.getJSONArray("output")
            assertEquals(List(output.length()) { output.getString(it) },
                TranscriptionVocabulary(List(input.length()) { input.getString(it) }, readings).supported(row.getString("source")))
        }
    }

    @Test fun hintsArePerUtteranceAndFailureReusesTheLocalDraft() {
        var quick = 0
        var selected = true
        val local = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = emptyList<VoiceSegment>()
            override fun transcribe(samples: FloatArray) = if (++quick == 1) "打开纸园档案。" else "不行。"
        }
        val hints = mutableListOf<List<String>>()
        val decoder = object : PreciseTranscription {
            override fun transcribe(pcm: FloatArray, terms: List<String>): String {
                hints.add(terms)
                if (hints.size == 2) throw EmptyRecognition()
                return "可读结果。"
            }
            override fun close() {}
        }
        val samples = floatArrayOf(0.5f)
        LocalQualityEngine(local, { selected }, { decoder }, vocabulary = {
            TranscriptionVocabulary(listOf("纸鸢档案", "Quartz"), readings)
        }).use {
            assertEquals("可读结果。", it.transcribe(samples))
            assertEquals("不行。", it.transcribe(samples))
            assertEquals(2, quick)
            selected = false
            assertEquals("不行。", it.transcribe(samples))
            assertEquals(listOf(listOf("纸鸢档案"), emptyList()), hints)
        }
        LocalQualityEngine(local, { true }, { decoder }).use {
            assertEquals("可读结果。", it.transcribe(samples))
            assertEquals(3, quick)
            assertEquals(emptyList<String>(), hints.last())
        }
    }

    @Test fun failureKeepsTheOriginalLocalEngineAndDoesNotRetryEachSentence() {
        val local = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = emptyList<VoiceSegment>()
            override fun transcribe(samples: FloatArray) = "不行。"
        }
        var attempts = 0
        LocalQualityEngine(local, { true }, { attempts++; error("out of memory") }, {}).use { engine ->
            repeat(2) { assertEquals("不行。", engine.recognize(floatArrayOf(0.5f)).text) }
        }
        assertEquals(1, attempts)
    }

    @Test fun selectedQuietReplyUsesChosenLocalQualityWithoutConsultingTheCloud() {
        val local = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = emptyList<VoiceSegment>()
            override fun transcribe(samples: FloatArray) = "快速"
        }
        var loads = 0
        val precise = object : PreciseTranscription {
            override fun transcribe(pcm: FloatArray, terms: List<String>) = "精细"
            override fun close() {}
        }
        for (available in listOf(true, false)) {
            LocalQualityEngine(local, { true }, {
                loads++
                if (!available) error("Insufficient memory")
                precise
            }, {}).use { quality ->
                val engine = CloudSpeechEngine(quality, { error("Cloud settings") },
                    CloudTranscriptionClient(open = { error("Unexpected upload") })) { error(it) }
                repeat(2) {
                    assertEquals(if (available) "精细" else "快速", engine.decodeSelectedReply(floatArrayOf(.5f)).text)
                }
            }
        }
        assertEquals(2, loads)
    }
}
