package top.jinso.tacit.audio

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.readableTranscript
import top.jinso.tacit.sync.pushConversationRelisten
import top.jinso.tacit.sync.DeviceStatus
import top.jinso.tacit.sync.pullChanges
import java.io.File
import java.io.IOException

class PhoneRelistenTest {
    private fun transcript(id: String, scene: String, end: Long, tagged: Boolean = true) =
        JSONObject().put("recordId", id).put("conversationId", scene).put("end", end)
            .put("utterances", JSONArray().put(JSONObject().apply { if (tagged) put("language", "zh") }))

    @Test fun aSettledLibraryNeverEnumeratesRecordingsOrLoadsTranscriptsTwice() {
        val disk = UntranscribedConversationTest.FakeAudioStore()
        var reads = 0
        val ledger = AudioLedger(object : AudioStore by disk {
            override fun transcripts() = disk.transcripts().also { reads++ }
            override fun clips(): List<JSONObject> = error("No pending conversations")
        })
        disk.addTranscript(transcript("legacy", "before", 0, tagged = false))
        assertTrue(ledger.pendingRelistenScenes { error("No tagged rows") }.isEmpty())
        repeat(7000) { disk.addTranscript(transcript("root-$it", "scene-$it", it.toLong())) }
        val scenes = ledger.pendingRelistenScenes {
            assertEquals(7000, it.size)
            emptySet()
        }
        assertTrue(scenes.isEmpty())
        assertEquals(2, reads)
    }

    @Test fun pendingScenesKeepTheirWholeContextOrderAndWaitForTheLastSpokenSample() {
        val disk = UntranscribedConversationTest.FakeAudioStore()
        val older = transcript("legacy", "one", 1_000, tagged = false)
        val current = transcript("pending", "one", 2_000)
        val context = transcript("already-done", "one", 3_000)
        val other = transcript("other", "two", 6_000)
        val busy = transcript("processing", "three", 4_000)
        val unassigned = transcript("no-scene", "", 7_000)
        listOf(older, other, busy, current, context, unassigned).forEach(disk::addTranscript)
        val tail = JSONObject().put("conversation", "one").put("start", 3_000).put("analyzed", true)
            .put("utterances", JSONArray().put(JSONObject().put("start", 0).put("length", SAMPLE_RATE)
                .put("done", true)))
        val working = JSONObject().put("conversation", "three").put("analyzed", false)
        var scans = 0
        val ledger = AudioLedger(object : AudioStore by disk {
            override fun clips() = listOf(tail, working).also { scans++ }
        })
        val scenes = ledger.pendingRelistenScenes { it.toSet() - "already-done" }
        assertEquals(1, scans)
        assertEquals(listOf(
            RelistenScene(setOf("pending"), listOf(older, current, context), 4_000 + AudioPolicy.CONVERSATION_GAP_MS),
            RelistenScene(setOf("other"), listOf(other), 6_000 + AudioPolicy.CONVERSATION_GAP_MS),
        ), scenes)
        tail.getJSONArray("utterances").getJSONObject(0).put("done", false)
        assertEquals(listOf(scenes.last()), ledger.pendingRelistenScenes { it.toSet() - "already-done" })
    }

    private val root = Ids.next()
    private val body = "[10:00:00] 我：温室的记录表放在桌上。\n[10:00:10] 对方 1：あお\n[10:00:11] 我：明早再浇水。"
    private val lines = listOf(
        line(0, "zh", 10_000, 0),
        line(1, "ja", 1_000, 10_000),
        line(2, "zh", 4_000, 11_000),
    )

    private fun line(index: Int, language: String, duration: Long, start: Long) =
        RelistenCandidate(root, index, ConversationLanguage.Segment(index.toString(), language, duration, null, start))

    @Test fun relistensOnlyTheMinorityLineAndPreservesTheOriginal() {
        val calls = mutableListOf<String>()
        val result = runRelisten(true, lines, { true }, { false }, {
            calls += "read ${it.lineIndex}"
            FloatArray(4)
        }, { language ->
            calls += "open $language"
            decoder({ calls += "decode"; SpeechRecognition("核对温室的温度。", "zh") }, { calls += "close" })
        })
        assertEquals(listOf("read 1", "open zh", "decode", "close"), calls)
        assertTrue(readableTranscript(body, result!!.getValue(root)).contains("核对温室的温度。"))
        assertTrue(readableTranscript(body).contains("あお"))
    }

    @Test fun missingAudioAndRecognitionErrorsLeaveTheFirstPass() {
        assertEquals(emptyMap<String, Map<Int, String?>>(), runRelisten(true, lines, { true }, { false }, { null }, {
            error("missing audio must not load the model")
        }))
        assertEquals(emptyMap<String, Map<Int, String?>>(), runRelisten(true, lines, { true }, { false }, { FloatArray(1) }, {
            decoder({ throw IOException("fictional decoder failure") })
        }))
    }

    @Test fun lowMemorySkipsAndFirstPassDefersBeforeLoading() {
        fun attempt(memory: Boolean, busy: Boolean) =
            runRelisten(true, lines, { memory }, { busy }, { error("audio should not be read") }, { error("model should not be loaded") })
        assertEquals(emptyMap<String, Map<Int, String?>>(), attempt(false, false))
        assertNull(attempt(true, true))
        assertFalse(relistenMemoryAvailable(true, Long.MAX_VALUE))
        assertFalse(relistenMemoryAvailable(false, RELISTEN_MIN_AVAILABLE_BYTES - 1))
        assertTrue(relistenMemoryAvailable(false, RELISTEN_MIN_AVAILABLE_BYTES))
    }

    @Test fun firstPassThatStartsDuringDecodeClosesTheModelWithoutPublishing() {
        var firstPass = false
        var closed = false
        assertNull(runRelisten(true, lines, { true }, { firstPass }, { FloatArray(1) }, {
            decoder({ firstPass = true; SpeechRecognition("核对温室的温度。", "zh") }, { closed = true })
        }))
        assertTrue(closed)
    }

    @Test fun memoryPressureDuringDecodeSkipsTheSceneAndReleasesTheModel() {
        val additionalLine = line(3, "en", 1_000, 15_000)
        for (scene in listOf(lines, lines + additionalLine)) {
            var lowMemory = false
            var closed = false
            val readLines = mutableListOf<Int>()
            val pcm = FloatArray(4) { 0.25f }
            val result = runRelisten(true, scene, { !lowMemory }, { false }, {
                readLines += it.lineIndex
                pcm
            }, {
                decoder({
                    lowMemory = true
                    SpeechRecognition("核对温室的温度。", "zh")
                }, { closed = true })
            })
            assertEquals(listOf(1), readLines)
            assertEquals(emptyMap<String, Map<Int, String?>>(), result)
            assertTrue(closed)
            assertArrayEquals(FloatArray(pcm.size), pcm, 0f)
        }
    }

    @Test fun relistenOutcomesMatchSharedFixtures() {
        val fixture = JSONObject(File("../../schema/fixtures/conversation-language.json").readText())
            .getJSONArray("relisten_outcome")
        for (index in 0 until fixture.length()) {
            val example = fixture.getJSONObject(index)
            val text = example.getString("text")
            val result = relistenReplacement(
                SpeechRecognition(text, (example.opt("language") as? String)), example.getString("main")
            )
            assertEquals(example.getString("name"),
                if (example.getString("expected") == "replace") text.trim() else null, result)
        }
    }

    @Test fun usesNativeLanguageOrTheTagAndCollapsesAnUnclearRetry() {
        assertEquals(SpeechRecognition("LED", "en"), senseVoiceRecognition("<|en|>LED", null))
        assertEquals(SpeechRecognition("嗯……", "zh"), senseVoiceRecognition("嗯……", "<|zh|>"))
        val result = runRelisten(true, lines, { true }, { false }, { FloatArray(1) }, {
            decoder({ SpeechRecognition("嗯……", "zh") })
        })
        assertEquals(mapOf(root to mapOf(1 to null)), result)
        assertFalse(readableTranscript(body, result!!.getValue(root)).contains("あお"))
        assertTrue(readableTranscript(body).contains("あお"))
    }

    @Test fun disabledOrUnsupportedDoesNotLoadOrUpload() = runBlocking {
        assertNull(runRelisten(false, lines, { error("memory") }, { error("capture") }, { error("audio") }, { error("model") }))
        for ((enabled, supported) in listOf(false to true, true to false)) {
            pushConversationRelisten(enabled, supported, { error("read outbox") }, { _, _ -> error("upload") }, { error("ack") })
        }
    }

    @Test fun pullsCapabilityOnlyWhenEnabledAndNeverRetriesARejectionWithoutTheFlag() {
        for ((enabled, echoed, rejectsFlag) in listOf(
            Triple(false, true, false), Triple(true, true, false), Triple(true, false, false), Triple(true, false, true),
        )) {
            val requests = mutableListOf<Boolean>()
            var supported: Boolean? = null
            val refusal = runCatching {
                pullChanges({ op, body ->
                    assertEquals("sync", op)
                    val requested = body.opt("conversation_relisten") == 1
                    requests += requested
                    if (requested && rejectsFlag) throw DeviceStatus(400, op)
                    JSONObject("""{"cursor":0,"more":false,"changes":[]}""").apply {
                        if (echoed) put("conversation_relisten", 1)
                    }
                }, onRelisten = if (enabled) { value -> supported = value } else null) {
                    error("empty page should not apply changes")
                }
            }.exceptionOrNull()
            assertEquals(listOf(enabled), requests)
            if (rejectsFlag) {
                assertEquals(400, (refusal as DeviceStatus).status)
                assertNull(supported)
            } else {
                assertNull(refusal)
                assertEquals(if (enabled) echoed else null, supported)
            }
        }
    }

    @Test fun sendsContractPayloadAndReusesBatchOnRetry() = runBlocking {
        val batch = RelistenBatch(root, Ids.next(), mapOf(1 to "核对温室的温度。", 2 to null))
        val seen = mutableListOf<String>()
        repeat(2) { attempt ->
            pushConversationRelisten(true, true, { listOf(batch to body) }, { op, json ->
                assertEquals("conversation.relisten.set", op)
                assertEquals(root, json.getString("record_id"))
                assertEquals(root, json.getString("revision_id"))
                assertEquals(batch.id, json.getString("batch_id"))
                val lines = json.getJSONArray("lines")
                assertEquals(2, lines.length())
                assertEquals(1, lines.getJSONObject(0).getInt("line_index"))
                assertEquals("あお", lines.getJSONObject(0).getString("original_text"))
                assertEquals("核对温室的温度。", lines.getJSONObject(0).getString("replacement"))
                assertEquals(true, lines.getJSONObject(1).get("collapsed"))
                seen += json.toString()
                JSONObject().put("duplicate", attempt != 0)
            }, { assertEquals(batch, it) })
        }
        assertEquals(seen[0], seen[1])
    }

    private fun decoder(decode: () -> SpeechRecognition, close: () -> Unit = {}) = object : RelistenDecoder {
        override fun decode(samples: FloatArray) = decode()
        override fun close() = close()
    }
}
