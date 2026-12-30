package top.jinso.tacit.audio

import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID

/** Real Keystore/filesystem, synthetic speech engine: exercises policy without consuming user recordings. */
@RunWith(AndroidJUnit4::class)
class AudioPipelineDeviceTest {
    private fun isolated(run: (EncryptedAudioStore, android.content.Context) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = File(base.noBackupFilesDir, "audio-pipeline-${UUID.randomUUID()}")
        val context = object : ContextWrapper(base) { override fun getNoBackupFilesDir() = directory.apply { mkdirs() } }
        try { run(EncryptedAudioStore(context), context) } finally { directory.deleteRecursively() }
    }
    private class FakeSpeech(private val seconds: Int = 1) : SpeechEngine {
        var calls = 0
        override fun segments(pcm: FloatArray): List<VoiceSegment> = (0 until seconds).map { n ->
            val vector = if (pcm[0] > 0.00005f) floatArrayOf(0f, 1f) else floatArrayOf(1f, 0f)
            VoiceSegment(n * SAMPLE_RATE, FloatArray(SAMPLE_RATE) { pcm[0] }, vector)
        }
        override fun transcribe(samples: FloatArray): String { calls++; return "本地文本 ghp_12345678901234567890" }
    }
    // A conversation only counts the user as present after 20 s of "me" (AudioPolicy.ME_PRESENT_SECONDS).
    private val ME_PRESENT = AudioPolicy.ME_PRESENT_SECONDS.toInt() + 1
    private fun add(store: EncryptedAudioStore, time: Long, me: Boolean = false, seconds: Int = 1) =
        store.add(ShortArray(SAMPLE_RATE * seconds) { if (me) 2 else 1 }, time)
    private fun meId(store: EncryptedAudioStore) = store.speakers().first {
        it.vectorAt("vector")[1] > .9 }.getString("id")

    private fun seedMe(store: EncryptedAudioStore) {
        store.addSpeaker(JSONObject().put("id", "seed-me").put("me", true)
            .put("vector", JSONArray(listOf(0f, 1f))).put("seconds", 0.0).put("segments", 0)
            .put("conversations", JSONArray()))
        store.saveSpeakers(store.speakers())
    }

    // Exercise only the per-file primitive on synthetic PCM, including a duplicated boundary.
    // A cross-device delete still requires a coordinated rewrite and a durable replay barrier.
    @Test fun overlappingAudioCutSurvivesReopenWithoutChangingAdjacentSamples() = isolated { store, context ->
        val t = System.currentTimeMillis() - 10_000
        val spans = listOf(0 until 50_000, 46_000 until 96_000)
        val cut = 38_400 until 57_600
        val signal = ShortArray(96_000) { (1 + it % 20_000).toShort() }
        val ids = spans.map { span ->
            val id = store.add(signal.sliceArray(span), t + span.first * 1000L / SAMPLE_RATE)
            val start = maxOf(span.first, cut.first) - span.first
            val last = minOf(span.last, cut.last) - span.first
            assertFalse(store.silenceSamples(id, listOf(start..last)))
            id
        }
        val reopened = EncryptedAudioStore(context)
        for ((span, id) in spans.zip(ids)) {
            val expected = FloatArray(span.count()) { offset ->
                val index = span.first + offset
                if (index in cut) 0f else signal[index] / 32768f
            }
            assertArrayEquals(expected, reopened.pcm(id), 0f)
        }
    }

    @Test fun aQuietReplyStaysAnIndependentSelectionAfterRestartAndDeletion() = isolated { store, context ->
        val start = System.currentTimeMillis() - 10_000
        val replies = listOf(1_600 until 5_600, 24_000 until 31_000)
        val original = ShortArray(2 * SAMPLE_RATE).apply {
            fill(8, replies.first().first, replies.first().last + 1)
            fill(-12, replies.last().first, replies.last().last + 1)
        }
        val source = store.add(original, start, captureRun = "fixture", dailySession = "fixture")
        var recognitions = 0
        val engine = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = emptyList<VoiceSegment>()
            override fun quietReplies(samples: FloatArray, occupied: List<IntRange>) = replies
            override fun transcribe(samples: FloatArray): String = error("Expected local recognition")
            override fun recognizeOnDevice(samples: FloatArray): SpeechRecognition {
                assertTrue(samples.size == replies.last().count() && samples.all { it == -12 / 32768f })
                recognitions++
                return SpeechRecognition("收到")
            }
        }
        val localOnly = CloudSpeechEngine(engine, { error("No cloud settings lookup") },
            CloudTranscriptionClient(open = { error("No connection expected") })) { error(it) }
        fun drain(disk: EncryptedAudioStore, publish: (AudioPublication) -> String) =
            AudioProcessor(disk, Any(), localOnly).drain({ true }, publish = publish)
        drain(store) { error("No selection") }
        assertNotNull(store.indexDbOrNull())
        assertFalse(store.hasStoredPcm(source))
        val disk = EncryptedAudioStore(context)
        val ledger = AudioLedger(disk)
        val rows = ledger.listConversations().sortedBy { it.start }
        assertEquals(2, rows.size)
        assertTrue(rows.all { it.untranscribedInfo?.hasQuietReplies == true && !it.userConfirmed })
        assertEquals(0, recognitions)
        val (first, last) = rows
        val selected = last.untranscribedClipIds.toSet()
        assertThrows(IllegalArgumentException::class.java) { ledger.confirmConversation(first.id, selected) }
        ledger.confirmConversation(last.id, selected)
        val published = mutableListOf<AudioPublication>()
        drain(EncryptedAudioStore(context)) { published += it; "quiet-test" }
        assertEquals(selected.single(), published.single().clipId)
        assertTrue(published.single().body.contains("说话人未确认：收到"))
        val reopened = EncryptedAudioStore(context)
        assertEquals(DeleteConversationAudioResult.DELETED,
            reopened.deleteConversationAudio(first.id, first.untranscribedClipIds.toSet()))
        val cold = EncryptedAudioStore(context)
        assertFalse(cold.hasStoredPcm(first.clipIds.single()))
        assertArrayEquals(FloatArray(replies.last().count()) { -12 / 32768f }, cold.pcm(selected.single()), 0f)
        drain(cold) { error("Repeated publication") }
        assertEquals(1, recognitions)
    }

    @Test fun aQuietReplyStraddlingTwoFilesHasOnePlayableCopyAndOneDeletion() = isolated { store, context ->
        val n = AUDIO_CLIP_SECONDS * SAMPLE_RATE
        val before = 640
        val answer = ShortArray(6000) { (it % 17 - 8).toShort() }
        val start = System.currentTimeMillis() - 65_000
        val run = "synthetic"
        val left = store.add(ShortArray(n).also { answer.copyInto(it, n - before, 0, before) },
            start, captureRun = run, dailySession = run, firstFrame = 0L)
        val right = store.add(ShortArray(4 * SAMPLE_RATE).also { answer.copyInto(it, 0, before) },
            start + AUDIO_CLIP_SECONDS * 1000L, captureRun = run, dailySession = run, firstFrame = n.toLong())
        val engine = object : SpeechEngine {
            override fun segments(pcm: FloatArray): List<VoiceSegment> = error("Expected a stream")
            override fun detector() = object : SpeechDetector {
                override val speaking = false
                override fun accept(frame: FloatArray) = Unit
                override fun next(): DetectedSpeech? = null
                override fun reset() = Unit
                override fun flush() = Unit
            }
            override fun quietReplies(samples: FloatArray, occupied: List<IntRange>): List<IntRange> {
                if (samples.size <= n) return emptyList()
                val span = n - before until n - before + answer.size
                assertTrue(occupied.isEmpty())
                return listOf(span)
            }
            override fun transcribe(samples: FloatArray): String = error("Not selected")
        }
        fun analyze(disk: EncryptedAudioStore) = AudioProcessor(disk, Any(), engine).drain({ true }) {
            error("No publication without confirmation")
        }
        analyze(store)
        val cold = EncryptedAudioStore(context)
        assertNotNull(cold.indexDbOrNull())
        assertFalse(cold.hasStoredPcm(left))
        assertFalse(cold.hasStoredPcm(right))
        val ledger = AudioLedger(cold)
        val row = ledger.listConversations().single()
        assertEquals(start + (n - before) * 1000L / SAMPLE_RATE, row.start)
        assertTrue(row.untranscribedInfo?.hasQuietReplies == true && !row.userConfirmed)
        val ids = row.untranscribedClipIds.toSet()
        val data = ledger.conversationSample(row.id, cold.clips(), ids)!!.read(cold)
        assertArrayEquals(FloatArray(answer.size) { answer[it] / 32768f }, data, 0f)
        assertEquals(DeleteConversationAudioResult.DELETED, cold.deleteConversationAudio(row.id, ids))
        val deleted = EncryptedAudioStore(context)
        analyze(deleted)
        assertFalse(deleted.hasStoredPcm(ids.single()))
        assertTrue(AudioLedger(deleted).listConversations().isEmpty())
    }

    @Test fun realSpeechModelsAreReleasedBetweenCaptureBatches() = isolated { store, isolatedContext ->
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = installedSpeechModels(context)
        val fixture = File(context.filesDir, "speech-fixture.pcm")
        assumeTrue(directory != null && fixture.isFile)
        val bytes = fixture.readBytes()
        val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        val raw = ShortArray(bytes.size / 2) { buffer.short }
        // Two clips together must reach AudioPolicy.ME_PRESENT_SECONDS (20 s) of speech to trigger transcription.
        val minSamples = SAMPLE_RATE * ((ME_PRESENT / 2) + 4)
        val pcm = if (raw.size >= minSamples) raw else ShortArray(minSamples) { raw[it % raw.size] }
        val t = System.currentTimeMillis() - 90_000
        LocalSpeechEngine(context, checkNotNull(directory)).use { engine ->
            val ledger = AudioLedger(store)
            val first = store.add(pcm, t, initialStage = AudioStage.QUEUE)
            val processor = AudioProcessor(store, Any(), object : SpeechEngine by engine {
                override fun transcribe(samples: FloatArray): String {
                    assertFalse("Voiceprint and CPU ASR must not stay loaded together", engine.voiceprintLoaded)
                    return engine.transcribe(samples)
                }
            })
            processor.drain({ true }) { error("Unmarked voice must not publish") }
            assertTrue(store.exists(first))
            assertFalse("The voiceprint model outlived its analysis batch", engine.voiceprintLoaded)

            ledger.markMe(store.speakers().first().getString("id"))
            val second = store.add(pcm, t + 30_000, initialStage = AudioStage.QUEUE)
            val published = mutableListOf<AudioPublication>()
            processor.drain({ true }) {
                published += it
                "test:${it.clipId}"
            }
            assertEquals(listOf(first, second), published.map { it.clipId })
            assertTrue(published.all { it.body.contains("本地") || it.body.contains("记录") })
            assertFalse("The CPU ASR model outlived its transcription batch", engine.transcriberLoaded)
            val clips = EncryptedAudioStore(isolatedContext).clips()
            assertEquals(2, clips.size)
            assertTrue(clips.all { it.audioStage() == AudioStage.PUBLISHED })
            val now = System.currentTimeMillis()
            assertTrue(clips.all { (it.audioDurations(now)[AudioStage.TRANSCRIPTION] ?: 0) > 0 })
            android.util.Log.i("TacitFixtureTiming", audioTimingReport(clips, now))
        }
    }

    // Reuse the provisioned synthetic Chinese fixture from realSpeechModelsAreReleasedBetweenCaptureBatches.
    @Test fun localAsrTranscribesOnlyTheNewListenOnlyMeetingBeforeVoiceEnrollment() = isolated { store, context ->
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val models = installedSpeechModels(base)
        val fixture = File(base.filesDir, "speech-fixture.pcm")
        assumeTrue(models != null && fixture.isFile)
        val audio = ByteBuffer.wrap(fixture.readBytes()).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val samples = ShortArray(minOf(audio.remaining(), SAMPLE_RATE * 12)).also { audio.get(it) }
        val t = System.currentTimeMillis() - 90_000
        val run = CallRun(CallApp("test.room", 10012, "Meeting", 1L), start = t + 45_000)
        val daily = store.add(samples, t)
        val old = store.add(samples, t + 20_000, captureRun = "old")
        store.saveClip(checkNotNull(store.clip(old)).put("meeting", "test.room/old"))
        val wire = ByteArrayOutputStream().apply { beginCall(run.app.uid) }
        VoiceFrames(wire, 0, listening = true).use { output ->
            repeat(samples.size / CALL_FRAME) { i ->
                output.pump(i * 20L, false, { fail("Must never ask for the mic") }) { local, pcm, offset, length ->
                    assertFalse(local)
                    samples.copyInto(pcm, offset, i * CALL_FRAME, i * CALL_FRAME + length)
                    length
                }
            }
        }
        wire.write(END)
        val saved = mutableListOf<String>()
        val result = CallTrialAudio({ true }, { assertEquals(run.app.uid, it) }) { pcm, first, _ ->
            saved += store.add(pcm, run.time(first), captureRun = run.id, firstFrame = first, call = run)
        }.receive(wire.toByteArray().inputStream())
        assertEquals(CallLevels.Listening, result)
        store.saveCallOutcome(run, result)
        val fresh = EncryptedAudioStore(context)
        val published = mutableListOf<AudioPublication>()
        LocalSpeechEngine(base, checkNotNull(models)).use { local ->
            AudioProcessor(fresh, Any(), local).drain({ true }) {
                published += it
                "record-" + it.clipId
            }
        }
        assertEquals(saved.single(), published.single().clipId)
        assertTrue(published.single().body.let { "本地" in it || "记录" in it })
        assertTrue(listOf(daily, old).all { fresh.exists(it) && fresh.clip(it)!!.getBoolean("analyzed") })
        assertTrue(AudioLedger(fresh).listConversations().all { it.callWarning == null })
    }

    @Test fun laterMeBackfillsEarlierClipOnlyInSameConversationWithStableNames() = isolated { store, context ->
        val t = System.currentTimeMillis() - 2_000_000
        val first = add(store, t, seconds = ME_PRESENT); val second = add(store, t + 30_000, me = true, seconds = ME_PRESENT)
        add(store, t + 700_002, seconds = ME_PRESENT)
        val speech = FakeSpeech(ME_PRESENT); val ledger = AudioLedger(store)
        val publications = mutableListOf<AudioPublication>()
        fun run() = AudioProcessor(store, Any(), speech).drain({ true }) { publications += it; "record:${it.clipId}" }
        run(); assertEquals(0, speech.calls)
        assertEquals(2, ledger.listConversations().size)
        ledger.markMe(meId(store)); run()
        assertEquals(listOf(first, second), publications.map { it.clipId })
        assertEquals(listOf(first, second), ledger.listConversations().single { it.recordIds.isNotEmpty() }.clipIds)
        assertTrue(publications[0].body.substringAfter("] ").startsWith("对方 1："))
        assertTrue(publications[1].body.substringAfter("] ").startsWith("我："))
        assertTrue(ledger.render("record:$second", "missing").startsWith("我："))
        // Others are not named (2026-12-06): the published label stays after their voice is gone.
        assertTrue(ledger.render("record:$first", "missing").startsWith("对方 1："))
        assertTrue(publications[0].body.substringAfter("] ").startsWith("对方 1：")) // immutable published body
        assertFalse(ledger.render("record:$first", "missing").contains("ghp_"))
        val restored = EncryptedAudioStore(context)
        assertEquals(ledger.render("record:$first", "missing"), AudioLedger(restored).render("record:$first", "missing"))
        assertTrue(File(context.noBackupFilesDir, "audio").listFiles()!!.none {
            it.isFile && it.readBytes().toString(Charsets.UTF_8).contains("本地文本")
        })
        run(); assertEquals(2 * ME_PRESENT, speech.calls) // one call per spoken second; no retranscription on rename/retry
    }

    @Test fun candidateCountsConversationsNotVadSpansOrClips() = isolated { store, _ ->
        val t = System.currentTimeMillis() - 2_000_000
        repeat(4) { add(store, t + it * 30_000, seconds = 5) }
        val speech = FakeSpeech(5)
        fun run() = AudioProcessor(store, Any(), speech).drain({ true }) { error("No me: must not publish") }
        run()
        var speaker = store.speakers().single()
        assertEquals(20, speaker.getInt("segments")); assertEquals(1, speaker.getJSONArray("conversations").length())
        assertFalse(AudioPolicy.candidate(speaker.getJSONArray("conversations").length(), speaker.getDouble("seconds")))
        add(store, t + 800_000, seconds = 5); run()
        speaker = store.speakers().single()
        assertEquals(2, speaker.getJSONArray("conversations").length())
        assertTrue(AudioPolicy.candidate(2, speaker.getDouble("seconds")))
        assertEquals(0, speech.calls)
    }

    @Test fun aLegacyShortCallCannotBorrowMySpeechFromTheMicrophoneOrAnotherCall() = isolated { store, _ ->
        val t = System.currentTimeMillis() - 120_000
        seedMe(store)
        fun call(offset: Long, seconds: Int, app: String, key: String) = store.add(ShortArray(seconds * SAMPLE_RATE) { 2 },
            t + offset, captureRun = key, firstFrame = 0).also { id ->
                store.saveClip(checkNotNull(store.clip(id)).put("meeting", "$app/$key"))
            }
        val before = add(store, t, me = true, seconds = ME_PRESENT)
        call(25_000, 4, "test.voice", "short")
        val longer = call(30_000, ME_PRESENT, "test.meeting", "longer")
        call(55_000, 4, "test.meeting", "same-app")
        call(60_000, 4, "test.other", "another-app")
        val speech = object : SpeechEngine by FakeSpeech() {
            override fun segments(pcm: FloatArray) = FakeSpeech(pcm.size / SAMPLE_RATE).segments(pcm)
        }
        val published = mutableListOf<String>()
        AudioProcessor(store, Any(), speech).drain({ true }) {
            published += it.clipId
            "record:${it.clipId}"
        }
        assertEquals(listOf(before, longer), published)
        assertEquals(5, AudioLedger(store).listConversations().size)
    }

    @Test fun onlyNewAcknowledgedCallsAutoTranscribeAndTheirQualitySurvivesReload() = isolated { store, context ->
        val t = System.currentTimeMillis() - 3_000_000
        val app = CallApp("test.meeting", 10020, "Conference", 1L)
        val first = CallRun(app)
        val second = CallRun(app)
        val pcm = ShortArray(SAMPLE_RATE) { 1 }
        val ambient = add(store, t)
        val old = store.add(pcm, t + 2_000, captureRun = "older")
        store.saveClip(checkNotNull(store.clip(old)).put("meeting", "test.meeting/older"))
        val a = store.add(pcm, t + 4_000, captureRun = first.id, call = first)
        // The room was quiet for more than the ten-minute daily conversation gap.
        val b = store.add(pcm, t + 1_300_000, captureRun = first.id, call = first)
        val c = store.add(pcm, t + 1_305_000, captureRun = second.id, call = second)
        store.saveCallOutcome(second, CallLevels.PlaybackOnly)
        val fresh = EncryptedAudioStore(context)
        val speech = FakeSpeech()
        val published = mutableListOf<String>()
        AudioProcessor(fresh, Any(), speech).drain({ true }) {
            published += it.clipId
            "record-${it.clipId}"
        }
        assertEquals(listOf(a, b, c), published)
        assertEquals(3, speech.calls)
        // A long-running call can finish after an earlier block has already produced text.
        fresh.saveCallOutcome(first, CallLevels.Partial)
        val reopened = EncryptedAudioStore(context)
        val ledger = AudioLedger(reopened)
        val rows = ledger.listConversations()
        assertEquals(4, rows.size)
        assertEquals(CallAudioWarning.Partial, rows.single { it.clipIds.toSet() == setOf(a, b) }.callWarning)
        assertEquals(CallAudioWarning.NoMicrophone, rows.single { c in it.clipIds }.callWarning)
        assertTrue(rows.filter { ambient in it.clipIds || old in it.clipIds }.all {
            it.callWarning == null && !it.transcribePending && it.recordIds.isEmpty()
        })
        assertFalse(ledger.eligible(checkNotNull(reopened.clip(a)), allowed = false))
        AudioProcessor(reopened, Any(), FakeSpeech()).drain({ true }) { error("Duplicate publication") }
    }

    @Test fun oldMeetingTagAndImportedAudioCannotBypassTheMicrophoneVoicePolicy() = isolated { store, _ ->
        val t = System.currentTimeMillis() - 60_000
        val meeting = add(store, t)
        val imported = add(store, t + 2000, me = true)
        store.clips().first { it.getString("id") == meeting }.put("meeting", "old.meeting")
        store.clips().first { it.getString("id") == imported }.put("origin", "import:old")
        seedMe(store)
        val speech = FakeSpeech()
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Out-of-scope audio must not publish") }
        assertEquals(0, speech.calls)
        assertFalse(store.clips().first { it.getString("id") == imported }.getBoolean("analyzed"))
    }

    @Test fun onlyNewMeetingSpeechReachesTheConfiguredCloudClient() = isolated { store, _ ->
        val t = System.currentTimeMillis() - 60_000
        add(store, t)
        val legacy = add(store, t + 2_000)
        store.saveClip(checkNotNull(store.clip(legacy)).put("meeting", "test.room/legacy"))
        val run = CallRun(CallApp("test.room", 10012, "Meeting", 1L), start = t + 4_000)
        val current = store.add(ShortArray(SAMPLE_RATE) { 12 }, run.start, captureRun = run.id, call = run)
        val local = FakeSpeech()
        val target = checkNotNull(TranscriptionSettings(cloud = true, provider = "openai-compatible",
            base = "https://example.invalid/v1", model = "test", key = "example").target())
        // Intercept the production HTTP writer before it opens any network connection.
        val bodies = mutableListOf<ByteArrayOutputStream>()
        val client = CloudTranscriptionClient { url ->
            object : HttpURLConnection(url) {
                private val body = ByteArrayOutputStream().also(bodies::add)
                override fun getOutputStream() = body
                override fun getInputStream() = """{"text":"测试会议"}""".byteInputStream()
                override fun getResponseCode() = 200
                override fun usingProxy() = false
                override fun connect() = error("No network")
                override fun disconnect() = Unit
            }
        }
        val remote = CloudSpeechEngine(local, { target }, client) { error(it) }
        val publications = mutableListOf<AudioPublication>()
        AudioProcessor(store, Any(), remote).drain({ true }) {
            publications += it
            "record-" + it.clipId
        }
        assertEquals(current, publications.single().clipId)
        assertTrue("测试会议" in publications.single().body)
        assertEquals(0, local.calls)
        val bytes = bodies.single().toByteArray()
        val offset = bytes.toString(Charsets.ISO_8859_1).indexOf("RIFF")
        assertTrue(offset >= 0)
        val wav = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(SAMPLE_RATE * 2, wav.getInt(offset + 40))
        repeat(SAMPLE_RATE) { assertEquals(12, wav.getShort(offset + 44 + 2 * it).toInt()) }
    }

    @Test fun aNoTextCallRemainsPlayableAfterRestartUntilTheUserRemovesIt() = isolated { store, context ->
        val app = CallApp("test.room", 10012, "Meeting", 1L)
        val run = CallRun(app)
        val clip = store.add(ShortArray(SAMPLE_RATE) { 420 }, run.start, captureRun = run.id, call = run)
        val unrelated = add(store, run.start + 5_000)
        val noWords = object : SpeechEngine by FakeSpeech() {
            override fun transcribe(samples: FloatArray) = "。"
            override fun recognize(samples: FloatArray) = SpeechRecognition("。")
        }
        AudioProcessor(store, Any(), noWords).drain({ true }) { error("No text to publish") }
        store.saveCallOutcome(run, CallLevels.MicrophoneOnly)
        val fresh = EncryptedAudioStore(context)
        val ledger = AudioLedger(fresh)
        val row = ledger.listConversations().single { it.callWithoutText }
        assertEquals(CallAudioWarning.NoPlayback, row.callWarning)
        assertTrue(row.hasUntranscribedClips && ledger.conversationAudioAvailable(row.id))
        assertEquals(420f / 32768, fresh.pcm(clip).first(), 0f)
        assertEquals(DeleteConversationAudioResult.DELETED, fresh.deleteConversationAudio(row.id, row.untranscribedClipIds.toSet()))
        val after = EncryptedAudioStore(context)
        assertFalse(after.exists(clip))
        assertTrue(after.exists(unrelated))
        assertFalse(AudioLedger(after).listConversations().any { it.id == row.id })
    }

    @Test fun expiredMeCannotAuthorizeRetainedNeighborsButPublishedTextSurvivesPruneAndClear() = isolated { store, context ->
        val t = System.currentTimeMillis() - 7 * 86_400_000L
        val old = add(store, t - 1000, me = true, seconds = ME_PRESENT)
        val kept = add(store, t + 30_000, seconds = ME_PRESENT)
        val speech = FakeSpeech(ME_PRESENT); val ledger = AudioLedger(store)
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unmarked") }
        ledger.markMe(meId(store))
        store.prune(7)
        assertFalse(store.exists(old)); assertTrue(store.exists(kept))
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Expired voice cannot authorize") }
        assertEquals(0, speech.calls)
        // Publish a new microphone recording with me present, then age it past retention.
        val meeting = add(store, System.currentTimeMillis(), me = true, seconds = ME_PRESENT)
        AudioProcessor(store, Any(), speech).drain({ true }) { "record:${it.clipId}" }
        val record = "record:$meeting"
        val group = ledger.listConversations().single { record in it.recordIds }.id
        store.clips().first { it.getString("id") == meeting }.put("start", t - 1000)
        store.prune(7)
        assertFalse(store.exists(meeting)); assertTrue(ledger.render(record, "missing").contains("本地文本"))
        store.clear()
        val restored = AudioLedger(EncryptedAudioStore(context))
        assertTrue(restored.render(record, "missing").startsWith("对方 1："))
        assertEquals(group, restored.listConversations().single().id)
        store.deleteRecord(record)
        assertEquals("missing", AudioLedger(store).render(record, "missing"))
        assertTrue(AudioLedger(store).listConversations().isEmpty())
    }

    @Test fun preparedEncryptedTextRecoversWithoutAsrAndDeletionDoesNotBackfill() = isolated { store, context ->
        val id = add(store, System.currentTimeMillis(), me = true, seconds = ME_PRESENT)
        seedMe(store)
        val speech = FakeSpeech(ME_PRESENT)
        try {
            AudioProcessor(store, Any(), speech).drain({ true }) { error("Simulated crash before commit") }
            fail("Expected crash")
        } catch (_: IllegalStateException) { }
        val restored = EncryptedAudioStore(context)
        AudioProcessor(restored, Any(), speech).drain({ true }) { "record" }
        assertEquals(ME_PRESENT, speech.calls)
        assertTrue(AudioLedger(restored).render("record", "missing").contains("本地文本"))
        restored.deleteRecord("record")
        assertFalse(restored.exists(id))
        AudioProcessor(restored, Any(), speech).drain({ true }) { error("Deleted clip must not be recreated") }
        assertEquals("missing", AudioLedger(restored).render("record", "missing"))
    }

    @Test fun unmarkIgnoreAndPauseRevokePendingBackfill() = isolated { store, _ ->
        val t = System.currentTimeMillis() - 60_000
        add(store, t, me = true)
        val speech = FakeSpeech(); val ledger = AudioLedger(store)
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unmarked") }
        val id = meId(store)
        ledger.markMe(id); ledger.unmarkMe(id)
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unmarked") }
        ledger.markMe(id); ledger.ignore(id, true)
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Ignored") }
        assertFalse(store.speakers().single().getBoolean("me"))
        ledger.ignore(id, false); ledger.markMe(id)
        AudioProcessor(store, Any(), speech).drain({ false }) { error("Paused") }
        assertEquals(0, speech.calls)
    }

    // Regression: one index held every clip and was rewritten in full several times per 30 s clip,
    // so CPU grew with recording time (about 9% of a core after 2 h on the Xiaomi 14 Ultra). Clips are index rows
    // now; AudioIndexMigrationTest.aCommitWritesOnlyWhatChanged checks a save writes only the rows it changed.
    @Test fun savingOneClipNeverRewritesTheOthers() = isolated { store, context ->
        val t = System.currentTimeMillis() - 3_600_000
        val speech = FakeSpeech()
        fun run() = AudioProcessor(store, Any(), speech).drain({ true }) { error("No me: must not publish") }
        val dir = File(context.noBackupFilesDir, "audio")
        add(store, t); run()
        repeat(40) { add(store, t + (it + 1) * 30_000L) }; run()
        add(store, t + 41 * 30_000L); run()
        assertTrue(store.usesIndexDb())
        assertTrue(dir.list()!!.none { it.contains(".meta.enc") || it.startsWith("index.enc") })
        val reloaded = EncryptedAudioStore(context)
        assertEquals(42, reloaded.clips().size)
        assertTrue(reloaded.clips().all { it.getBoolean("analyzed") && it.getJSONArray("utterances").length() == 1 })
    }

    // Regression: clips with no voice were kept for the whole retention period (about 2.7 GB a day).
    @Test fun silentMicrophoneClipIsDeletedOnceAnalyzed() = isolated { store, context ->
        val silent = add(store, System.currentTimeMillis() - 60_000)
        val voiced = add(store, System.currentTimeMillis() - 30_000, me = true)
        val voice = FakeSpeech()
        // Samples of value 1 stand for silence, value 2 for a voice.
        val processor = AudioProcessor(store, Any(), object : SpeechEngine by voice {
            override fun segments(pcm: FloatArray) = if (pcm[0] > 0.00005f) voice.segments(pcm) else emptyList()
        })
        processor.drain({ true }) { error("No me: must not publish") }
        assertFalse(store.exists(silent)); assertTrue(store.exists(voiced))
        assertEquals(listOf(voiced), store.clips().map { it.getString("id") })
        val dir = File(context.noBackupFilesDir, "audio")
        assertFalse(File(dir, "$silent.meta.enc").exists())
        assertEquals(listOf(voiced), EncryptedAudioStore(context).clips().map { it.getString("id") })
    }

    @Test fun layoutOneIndexMigratesIntoTheDatabaseOnce() = isolated { store, context ->
        val id = UUID.randomUUID().toString()
        val dir = File(context.noBackupFilesDir, "audio")
        store.writeLegacy("$id.pcm.enc", ByteArray(SAMPLE_RATE * 2) { 1 })
        val legacy = JSONObject()
            .put("clips", JSONArray().put(JSONObject().put("id", id).put("start", 1L).put("samples", SAMPLE_RATE)
                .put("analyzed", true).put("utterances", JSONArray().put(JSONObject().put("start", 0)
                    .put("length", SAMPLE_RATE).put("speaker", "s").put("vector", JSONArray(listOf(0.25f, 0.5f)))))))
            .put("speakers", JSONArray().put(JSONObject().put("id", "s").put("vector", JSONArray(listOf(0f, 1f)))
                .put("seconds", 1.0).put("segments", 1).put("conversations", JSONArray())))
            .put("clips_layout_probe", true)
        store.writeLegacyIndex(legacy.toString().toByteArray())
        val migrated = EncryptedAudioStore(context)
        assertEquals(listOf(id), migrated.clips().map { it.getString("id") })
        assertTrue(migrated.usesIndexDb())
        // Old per-line voiceprints are not carried over (docs/rules/audio.md, 2026-12-14); the voice keeps its own.
        assertFalse(migrated.clips().single().getJSONArray("utterances").getJSONObject(0).has("vector"))
        assertArrayEquals(floatArrayOf(0f, 1f), migrated.speakers().single().vectorAt("vector"), 0f)
        assertTrue(dir.list()!!.none { it.startsWith("index.enc") || it.contains(".meta.enc") || it.contains(".speaker.enc") })
        val reopened = EncryptedAudioStore(context)
        assertEquals(listOf(id), reopened.clips().map { it.getString("id") })
        assertTrue(reopened.indexText().contains("clips_layout_probe"))
    }

    @Test fun policyRevokedDuringAsrCannotPersistOrPublishReturnedText() = isolated { store, _ ->
        add(store, System.currentTimeMillis(), me = true)
        seedMe(store)
        var active = true
        val fake = FakeSpeech()
        val interrupted = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = fake.segments(pcm)
            override fun transcribe(samples: FloatArray): String {
                active = false
                return "must-not-be-saved"
            }
        }
        AudioProcessor(store, Any(), interrupted).drain({ active }) { error("Permission was revoked") }
        assertFalse(store.indexText().contains("must-not-be-saved"))
        assertTrue(store.transcripts().isEmpty())
    }



    // Once "me" is known only "me" stays (2026-12-06): named and skipped voices go with their ended conversation.
    @Test fun expiredOtherVoicesGoOnceMeIsKnownButTextStays() = isolated { store, context ->
        val day = 86_400_000L; val now = System.currentTimeMillis()
        val old = add(store, now - 8 * day); val fresh = add(store, now)
        fun heard(clip: String, vararg speakers: String) = store.clips().first { it.getString("id") == clip }
            .put("analyzed", true).put("utterances", JSONArray(speakers.mapIndexed { n, s -> JSONObject()
                .put("start", 0).put("length", SAMPLE_RATE).put("speaker", s).put("done", true)
                .put("record", "record-$clip").put("text", "第 $n 句") }))
        heard(old, "passer-by", "named", "ignored", "seed-me"); heard(fresh, "still-heard")
        listOf("passer-by", "named", "ignored", "seed-me", "still-heard").forEach { id ->
            store.addSpeaker(JSONObject().put("id", id).put("vector", JSONArray(listOf(1f, 0f)))
                .put("seconds", 1.0).put("segments", 1).put("conversations", JSONArray()).apply {
                    if (id == "named") put("name", "同事"); if (id == "ignored") put("ignored", true); if (id == "seed-me") put("me", true) })
        }
        val ledger = AudioLedger(store); store.commit(store.clips(), store.speakers()); ledger.prepare()
        store.prune(7)
        val kept = setOf("seed-me", "still-heard")
        assertEquals(kept, store.speakers().map { it.getString("id") }.toSet())
        assertEquals(kept, EncryptedAudioStore(context).speakers().map { it.getString("id") }.toSet())
        // Published text keeps its own labels after the voice behind it is gone.
        // A voice under 6 seconds is plain 对方 (2026-12-06); either way the text is kept.
        val rendered = ledger.render("record-$old", "missing")
        assertTrue(rendered, Regex("对方( \\d+)?：第 0 句").containsMatchIn(rendered))
    }
}
