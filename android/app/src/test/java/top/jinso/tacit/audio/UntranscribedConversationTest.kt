package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.OperationJournal
import java.io.IOException
import java.util.UUID

class UntranscribedConversationTest {
    @Test fun aPlayableConversationStillChecksUntranscribedAudioAndCountsMyRetainedSpeech() {
        val disk = FakeAudioStore()
        disk.addSpeaker(JSONObject().put("id", "mine").put("me", true))
        val clips = List(10) { i ->
            val row = JSONObject().put("start", 0).put("length", SAMPLE_RATE)
                .put("speaker", if (i in 6..8) "mine" else "other").put("done", i < 8)
            if (i < 8) row.put("record", "r-$i")
            JSONObject().put("id", "c-$i").put("start", i * 30_000L).put("samples", SAMPLE_RATE)
                .put("analyzed", true).put("conversation", "talk").put("utterances", JSONArray().put(row))
        }
        val probes = mutableListOf<String>()
        val store = object : AudioStore by disk {
            override fun clips() = clips
            override fun exists(id: String): Boolean {
                probes += id
                return id !in setOf("c-0", "c-7", "c-9")
            }
        }
        val talk = AudioLedger(store).listConversations().single()
        assertTrue(talk.audioAvailable)
        assertEquals(listOf("c-8"), talk.untranscribedClipIds)
        assertEquals(2_000L, talk.untranscribedInfo!!.mySpeechMillis)
        assertEquals(clips.map { it.audioClipId() }, talk.clipIds)
        assertTrue("Unrelated published clips were probed: $probes", probes.none { it in setOf("c-2", "c-3", "c-4", "c-5") })
    }

    internal class FakeAudioStore : AudioErasureStore {
        private var headJson: String = JSONObject().toString()
        private val clipMeta = LinkedHashMap<String, String>()
        private val speakerMeta = LinkedHashMap<String, String>()
        private val pcmData = LinkedHashMap<String, FloatArray>()
        private var loaded: JSONObject? = null

        private val index: JSONObject
            get() = loaded ?: reload()

        fun reload(): JSONObject {
            val head = JSONObject(headJson)
            val clips = clipMeta.values.map { JSONObject(it) }
                .filter { pcmData.containsKey(it.getString("id")) }
                .sortedBy { it.getLong("start") }
            val speakers = speakerMeta.values.map { JSONObject(it) }
                .sortedWith(compareBy({ it.optLong("order") }, { it.getString("id") }))
            return head.put("clips", JSONArray(clips)).put("speakers", JSONArray(speakers)).also { loaded = it }
        }

        fun addClip(start: Long, samples: FloatArray): String {
            val id = UUID.randomUUID().toString()
            pcmData[id] = samples.copyOf()
            val clip = JSONObject().put("id", id).put("start", start)
                .put("samples", samples.size).put("analyzed", false).put("utterances", JSONArray())
            index.getJSONArray("clips").put(clip)
            clipMeta[id] = clip.toString()
            return id
        }

        fun dropPcm(clipId: String) {
            pcmData.remove(clipId)
        }

        fun dropClipMetadata(clipId: String) {
            clipMeta.remove(clipId)
            reload()
        }

        override fun clips(): List<JSONObject> = index.getJSONArray("clips").objects()
        override fun speakers(): List<JSONObject> = index.getJSONArray("speakers").objects()
        override fun transcripts(): List<JSONObject> = index.optJSONArray("transcripts")?.objects().orEmpty()
        override fun addSpeaker(speaker: JSONObject) { index.getJSONArray("speakers").put(speaker) }
        override fun addTranscript(row: JSONObject) { array("transcripts").put(row) }
        override fun conversations(): List<JSONObject> = index.optJSONArray("conversations")?.objects().orEmpty()
        override fun addConversation(conversation: JSONObject) { array("conversations").put(conversation) }
        override fun localVoiceState(): JSONObject? = index.optJSONObject(LOCAL_VOICE)
        override fun setLocalVoiceState(state: JSONObject?) {
            if (state == null) index.remove(LOCAL_VOICE) else index.put(LOCAL_VOICE, state)
        }
        private fun array(name: String) = index.optJSONArray(name) ?: JSONArray().also { index.put(name, it) }
        override fun exists(id: String): Boolean = pcmData.containsKey(id)
        override fun pcm(id: String): FloatArray = checkNotNull(pcmData[id]).copyOf()

        override fun discard(clipId: String) {
            pcmData.remove(clipId)
            clipMeta.remove(clipId)
            index.put("clips", JSONArray(clips().filterNot { it.getString("id") == clipId }))
            save()
        }

        override fun silenceSamples(id: String, ranges: List<IntRange>): Boolean {
            val pcm = checkNotNull(pcmData[id])
            for (range in ranges) pcm.fill(0f, range.first, range.last + 1)
            return pcm.all { it == 0f }
        }

        override fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean,
            removeTranscript: (JSONObject) -> Boolean) = erase(clipIds, removeConversation, removeTranscript, emptyList())

        override fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean,
            removeTranscript: (JSONObject) -> Boolean, rewritten: List<JSONObject>) {
            clipIds.forEach { pcmData.remove(it); clipMeta.remove(it) }
            val replacements = rewritten.associateBy { it.audioClipId() }
            index.put("clips", JSONArray(clips().filterNot { it.audioClipId() in clipIds }
                .map { replacements[it.audioClipId()] ?: it }))
            index.put("transcripts", JSONArray(transcripts().filterNot(removeTranscript)))
            val conversations = index.optJSONArray("conversations")?.objects().orEmpty()
            index.put("conversations", JSONArray(conversations.filterNot(removeConversation)))
            commit(rewritten)
        }

        override fun prune(days: Int) {
            val now = System.currentTimeMillis()
            val (drop, keep) = clips().partition { AudioPolicy.expired(it.getLong("start"), now, days) }
            if (drop.isEmpty()) return
            index.put("clips", JSONArray(keep))
            drop.forEach { val id = it.getString("id"); pcmData.remove(id); clipMeta.remove(id) }
        }

        override fun save(vararg clips: JSONObject) = commit(clips.toList())

        override fun commit(clips: Collection<JSONObject>, speakers: Collection<JSONObject>) {
            val names = index.keys().asSequence().filter { it != "clips" && it != "speakers" }.toList().toTypedArray()
            headJson = JSONObject(index, names).toString()
            clips.forEach(::saveClip)
            saveSpeakers(speakers)
        }

        override fun saveClip(clip: JSONObject) {
            clipMeta[clip.getString("id")] = clip.toString()
        }

        override fun saveQuietAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?,
            replies: List<QuietClip>, retainSource: Boolean) {
            val source = pcmData.getValue(clip.audioClipId())
            for (reply in replies) {
                pcmData[reply.id] = source.copyOfRange(reply.range.first, reply.range.last + 1)
                index.getJSONArray("clips").put(reply.clip)
                addConversation(reply.conversation)
            }
            if (retainSource) silenceSamples(clip.audioClipId(), replies.map { it.range }) else discard(clip.audioClipId())
            commit(replies.map { it.clip } + listOfNotNull(clip.takeIf { retainSource }), voices)
        }

        override fun saveSpeakers(speakers: Collection<JSONObject>) {
            speakers.forEach { speakerMeta[it.getString("id")] = it.toString() }
        }

        override fun deleteConversationAudio(conversationId: String, clipIds: Set<String>): DeleteConversationAudioResult =
            eraseConversationAudio(conversationId, clipIds)
    }

    private class FakeSpeech(private val reply: () -> String = { "这是一段确认补转写的对话" }) : SpeechEngine {
        var transcribeCalls = 0
        override fun segments(pcm: FloatArray): List<VoiceSegment> {
            val vector = if (pcm[0] > 0.5f) floatArrayOf(1f, 0f) else floatArrayOf(0f, 1f)
            return listOf(VoiceSegment(0, pcm.copyOf(), vector))
        }

        override fun transcribe(samples: FloatArray): String {
            transcribeCalls++
            return reply()
        }
    }

    @Test fun offlineAudioProcessingRecoversCaptureAndKeepsItsTraceAcrossRestartAndAsrRetry() {
        val now = System.currentTimeMillis()
        val scope = "fixture pairing scope"
        val store = FakeAudioStore()
        val rawClipId = store.addClip(now - 5000, FloatArray(SAMPLE_RATE) { .8f })
        val clip = store.clips().single().put("operationScope", scope).put("capturedAt", now - 4000)
        store.saveClip(clip)
        var disk: String? = null
        var failure = true
        val speech = FakeSpeech {
            if (failure) throw IOException("synthetic private path /fixture/sample.pcm")
            "synthetic transcript"
        }
        fun observe(block: OperationJournal.() -> Unit) {
            val journal = OperationJournal(disk?.let(::JSONObject), scope, now)
            journal.block()
            disk = journal.snapshot().toString()
        }
        fun process(publish: (AudioPublication) -> String?) =
            AudioProcessor(store, Any(), speech, journal = ::observe).drain({ true }, publish = publish)
        process { error("No voice match or confirmation yet") }
        val ledger = AudioLedger(store)
        ledger.confirmConversation(ledger.listConversations().single().id, setOf(rawClipId))
        try {
            process { error("A failed transcription cannot publish a record") }
            fail("Expected synthetic ASR failure")
        } catch (_: IOException) { }
        observe {
            val events = batch()!!.events
            assertEquals(listOf("intent", "accepted", "state", "attempt", "attempt", "error"),
                events.map { it.getString("phase") })
            assertFalse(events.any { it.getString("phase") == "result" })
        }

        store.reload()
        failure = false
        process {
            assertTrue(it.body.contains("synthetic transcript"))
            "fixture raw record id"
        }
        store.reload()
        process { error("Completed audio must not publish twice") }
        observe {
            val batch = batch()!!
            assertEquals(1, batch.events.map { it.getString("trace_key") }.distinct().size)
            assertEquals((1..8).toList(), batch.events.map { it.getInt("seq") })
            assertEquals("succeeded", batch.events.single { it.getString("phase") == "result" }.getString("outcome"))
            for (privateValue in listOf(rawClipId, "synthetic transcript", "/fixture/sample.pcm", "fixture raw record id", scope)) {
                assertFalse(batch.body().toString().contains(privateValue))
            }
        }
    }

    @Test fun userConfirmedPolicyStillRespectsAllowedFlag() {
        assertTrue(AudioPolicy.conversationAllowed(meMarked = false, mePresentInRetainedAudio = false, allowed = true, userConfirmed = true))
        assertFalse(AudioPolicy.conversationAllowed(meMarked = false, mePresentInRetainedAudio = false, allowed = false, userConfirmed = true))
        assertFalse(AudioPolicy.conversationAllowed(meMarked = false, mePresentInRetainedAudio = false, allowed = true, userConfirmed = false))
    }

    @Test fun confirmingOneConversationTranscribesItWithoutPollutingMeVoiceprint() {
        val store = FakeAudioStore()
        val now = System.currentTimeMillis()
        val firstClip = store.addClip(now - 900_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        val secondClip = store.addClip(now - 60_000L, FloatArray(SAMPLE_RATE * 5) { 0.8f })
        val speech = FakeSpeech()
        val ledger = AudioLedger(store)
        val queries = AudioQueries(store, ledger, { 7 })
        val published = mutableListOf<AudioPublication>()

        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(0, speech.transcribeCalls)
        assertTrue(published.isEmpty())

        val before = queries.listConversations()
        assertEquals(2, before.size)
        assertTrue(before.all { it.recordIds.isEmpty() && it.audioAvailable && !it.userConfirmed && !it.transcribePending })
        val target = before.single { firstClip in it.clipIds }
        val untouched = before.single { secondClip in it.clipIds }
        assertTrue(queries.conversationAudioAvailable(target.id))

        // Confirm only the target conversation's explicit clips and reload from serialized JSON to verify persistence.
        ledger.confirmConversation(target.id, target.untranscribedClipIds.toSet())
        store.reload()
        val reloadedLedger = AudioLedger(store)
        val reloadedQueries = AudioQueries(store, reloadedLedger, { 7 })

        assertTrue(reloadedLedger.isConversationConfirmed(target.id))
        assertFalse(reloadedLedger.isConversationConfirmed(untouched.id))
        val queued = reloadedQueries.listConversations().single { it.id == target.id }
        assertTrue(queued.userConfirmed)
        assertTrue(queued.transcribePending)

        // None of the speakers may be marked as "me".
        assertTrue(store.speakers().none { it.optBoolean("me") })
        assertNull(reloadedLedger.meVoice())

        // Drain without any "me" voice or Mac voiceprint: only the confirmed conversation transcribes.
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(listOf(firstClip), published.map { it.clipId })
        assertEquals(1, speech.transcribeCalls)
        // One 5-second voice that matches nobody is too short to number.
        assertTrue(published.single().body.contains("对方：这是一段确认补转写的对话"))
        assertTrue(store.speakers().none { it.optBoolean("me") })
        assertNull(reloadedLedger.meVoice())

        val after = reloadedQueries.listConversations()
        val doneTarget = after.single { it.id == target.id }
        val stillUntranscribed = after.single { it.id == untouched.id }
        assertEquals(listOf("rec:$firstClip"), doneTarget.recordIds)
        assertFalse(doneTarget.transcribePending)
        assertTrue(stillUntranscribed.recordIds.isEmpty())
        assertFalse(stillUntranscribed.userConfirmed)
    }

    @Test fun confirmedConversationRecoversAfterCrashWithoutReRunningAsr() {
        val store = FakeAudioStore()
        val clipId = store.addClip(System.currentTimeMillis() - 60_000L, FloatArray(SAMPLE_RATE * 3) { 0.2f })
        val speech = FakeSpeech()
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unconfirmed") }
        val ledger = AudioLedger(store)
        val conv = ledger.listConversations().single()
        ledger.confirmConversation(conv.id, conv.untranscribedClipIds.toSet())

        try {
            AudioProcessor(store, Any(), speech).drain({ true }) { error("Simulated publish crash") }
            fail("Expected publish crash")
        } catch (_: IllegalStateException) { }
        assertEquals(1, speech.transcribeCalls)

        // Reload persisted state and retry: prepared text publishes without running ASR again.
        store.reload()
        val published = mutableListOf<AudioPublication>()
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(1, speech.transcribeCalls)
        assertEquals(listOf(clipId), published.map { it.clipId })
    }

    @Test fun automaticDailySpeechWithOnlyPunctuationStaysPlayableUntilAnExplicitRetry() {
        val store = FakeAudioStore()
        val start = System.currentTimeMillis() - 60_000
        val id = store.addClip(start, FloatArray(SAMPLE_RATE * 23) { .8f })
        val clip = store.clips().single()
        clip.startAudioTiming(AudioStage.QUEUE, start + 23_000)
        store.saveClip(clip)
        val ledger = AudioLedger(store)
        val voice = Voiceprint(floatArrayOf(1f, 0f), .80)
        val speech = FakeSpeech {
            val active = ledger.listConversations().single()
            assertTrue("automatic ASR must not be described as insufficient speech", active.transcribePending)
            "……。"
        }
        val processor = AudioProcessor(store, Any(), speech, voice)
        processor.drain({ true }) { error("Punctuation must not publish") }
        store.reload()
        processor.drain({ true }) { error("No automatic retry") }
        assertEquals(1, speech.transcribeCalls)
        val missing = ledger.listConversations().single()
        assertEquals(listOf(id), missing.untranscribedClipIds)
        assertTrue(missing.untranscribedAudioAvailable && ledger.conversationAudioAvailable(missing.id))
        assertFalse(missing.userConfirmed || missing.transcribePending)
        assertEquals(start, missing.untranscribedStart)
        assertEquals(start + 23_000, missing.untranscribedEnd)
        ledger.confirmConversation(missing.id, setOf(id))
        store.reload()
        val retry = FakeSpeech()
        AudioProcessor(store, Any(), retry).drain({ true }) { "recovered" }
        assertEquals(1, retry.transcribeCalls)
        assertEquals(listOf("recovered"), ledger.listConversations().single().recordIds)
        assertFalse(ledger.listConversations().single().hasUntranscribedClips)
    }

    @Test fun punctuationOnlyAsrClearsPendingState() {
        val store = FakeAudioStore()
        store.addClip(System.currentTimeMillis() - 60_000L, FloatArray(SAMPLE_RATE * 2) { 0.2f })
        val speech = FakeSpeech { "。。。" }
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unconfirmed") }
        val ledger = AudioLedger(store)
        val conv = ledger.listConversations().single()
        ledger.confirmConversation(conv.id, conv.untranscribedClipIds.toSet())
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Punctuation must not publish") }

        val after = ledger.listConversations().single()
        assertTrue(after.recordIds.isEmpty())
        assertTrue(after.userConfirmed)
        assertFalse(after.transcribePending)
    }

    @Test fun priorManualCompletionsRemainPlayableButNeverAuthorizeAnotherUpload() {
        val store = FakeAudioStore()
        val clipId = store.addClip(System.currentTimeMillis() - 60_000, FloatArray(SAMPLE_RATE * 4) { .2f })
        val ledger = AudioLedger(store)
        AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("Unknown voice") }
        val id = ledger.listConversations().single().id
        ledger.confirmConversation(id, setOf(clipId))
        // 0.25.0 retained a completed manual selection even when no text was published.
        val clip = store.clips().single()
        clip.getJSONArray("utterances").objects().forEach { it.put("done", true) }
        store.save(clip)
        store.reload()
        AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("Already complete") }
        val prior = ledger.listConversations().single()
        assertEquals(listOf(clipId), prior.untranscribedClipIds)
        assertTrue(ledger.conversationAudioAvailable(id))
        assertFalse(prior.transcribePending)
        assertTrue(runCatching { ledger.confirmConversation(id, setOf(clipId)) }.isFailure)
    }

    @Test fun confirmingExpiredConversationFailsClearly() {
        val store = FakeAudioStore()
        val clipId = store.addClip(System.currentTimeMillis() - 60_000L, FloatArray(SAMPLE_RATE * 2) { 0.2f })
        val speech = FakeSpeech()
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unconfirmed") }
        val ledger = AudioLedger(store)
        val id = ledger.listConversations().single().id
        store.dropPcm(clipId)

        assertFalse(ledger.conversationAudioAvailable(id))
        try {
            ledger.confirmConversation(id, setOf(clipId))
            fail("Expired clip must not be confirmable")
        } catch (_: IllegalArgumentException) { }
        try {
            ledger.confirmConversation(id, emptySet())
            fail("Empty clip set must be rejected")
        } catch (_: IllegalArgumentException) { }
    }

    @Test fun withdrawnSpeechIsNeverOfferedAsTheSampleOrForAnotherTranscription() {
        val store = FakeAudioStore()
        val t = System.currentTimeMillis() - 90_000L
        val withdrawn = store.addClip(t, FloatArray(SAMPLE_RATE * 10) { .2f })
        val later = store.addClip(t + 30_000, FloatArray(SAMPLE_RATE * 2) { .2f })
        val ledger = AudioLedger(store)
        val processor = AudioProcessor(store, Any(), FakeSpeech())
        processor.drain({ true }) { error("Unconfirmed") }
        val conv = ledger.listConversations().single().id
        ledger.confirmConversation(conv, setOf(withdrawn))
        processor.drain({ true }) { null }
        store.reload()
        val pending = ledger.listConversations().single()
        assertEquals(listOf(later), pending.untranscribedClipIds)
        assertEquals(later, pickConversationSample(store.clips(), conv, store::exists, untranscribedOnly = true)?.clipId)
        assertTrue(runCatching { ledger.confirmConversation(conv, setOf(withdrawn)) }.isFailure)
    }

    @Test fun pickConversationSampleChoosesLongestRetainedUtteranceCappedAtTenSeconds() {
        val shortClip = JSONObject().put("id", "c1").put("conversation", "conv-a").put("samples", SAMPLE_RATE * 15)
            .put("utterances", JSONArray()
                .put(JSONObject().put("start", 0).put("length", SAMPLE_RATE * 2))
                .put(JSONObject().put("start", SAMPLE_RATE * 2).put("length", SAMPLE_RATE * 12)))
        val otherClip = JSONObject().put("id", "c2").put("conversation", "conv-b").put("samples", SAMPLE_RATE * 20)
            .put("utterances", JSONArray().put(JSONObject().put("start", 0).put("length", SAMPLE_RATE * 20)))

        val picked = pickConversationSample(listOf(shortClip, otherClip), "conv-a", exists = { it == "c1" })
        assertEquals(SpeakerSample("c1", SAMPLE_RATE * 2, SAMPLE_RATE * 12, null), picked)

        // When audio no longer exists, returns null.
        assertNull(pickConversationSample(listOf(shortClip, otherClip), "conv-a", exists = { false }))
    }

    @Test fun deletionCannotExpandOrSubstituteTheClipsSeenInTheConfirmation() {
        val store = FakeAudioStore()
        val ledger = AudioLedger(store)
        fun add(start: Long): String {
            val id = store.addClip(start, FloatArray(SAMPLE_RATE * 3) { .2f })
            AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("Unconfirmed") }
            return id
        }
        val a = add(100_000L)
        val shown = ledger.listConversations().single()
        assertEquals(listOf(a), shown.untranscribedClipIds)
        val b = add(120_000L)
        val latest = ledger.listConversations().single()
        assertEquals(shown.id, latest.id)
        assertEquals(setOf(a, b), latest.untranscribedClipIds.toSet())
        assertEquals(DeleteConversationAudioResult.CHANGED, store.deleteConversationAudio(shown.id, shown.untranscribedClipIds.toSet()))
        store.reload()
        assertTrue(store.exists(a) && store.exists(b))
        store.discard(a)
        assertEquals(listOf(b), ledger.listConversations().single().untranscribedClipIds)
        assertEquals(DeleteConversationAudioResult.CHANGED, store.deleteConversationAudio(shown.id, shown.untranscribedClipIds.toSet()))
        assertEquals(DeleteConversationAudioResult.CHANGED, store.deleteConversationAudio(latest.id, latest.untranscribedClipIds.toSet()))
        assertTrue(store.exists(b))
        assertEquals(DeleteConversationAudioResult.DELETED, store.deleteConversationAudio(latest.id, setOf(b)))
        assertFalse(store.exists(b))
    }

    @Test fun deletingVisibleSpeechKeepsASeparateQuietClipAndItsConversation() {
        val store = FakeAudioStore()
        val quiet = store.addClip(100_000, FloatArray(SAMPLE_RATE * 3) { .2f })
        val voice = store.addClip(120_000, FloatArray(SAMPLE_RATE * 3) { .2f })
        AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("Unconfirmed") }
        val clip = store.clips().single { it.audioClipId() == quiet }
        clip.getJSONArray("utterances").getJSONObject(0).put("done", true)
        clip.put("emptyDailyText", true)
        store.save(clip)
        val shown = AudioLedger(store).listConversations().single()
        assertEquals(listOf(voice), shown.untranscribedClipIds)
        assertEquals(DeleteConversationAudioResult.DELETED, store.deleteConversationAudio(shown.id, shown.untranscribedClipIds.toSet()))
        store.reload()
        assertFalse(store.exists(voice))
        assertTrue(store.exists(quiet))
        assertNotNull(store.conversation(shown.id))
        assertEquals(listOf(quiet), AudioLedger(store).listConversations().single().untranscribedClipIds)
    }

    @Test fun deletingUntranscribedConversationRemovesOnlyItsAudioAndPreservesOthers() {
        val store = FakeAudioStore()
        val now = System.currentTimeMillis()
        val clipA = store.addClip(now - 900_000L, FloatArray(SAMPLE_RATE * 3) { 0.2f })
        val clipB = store.addClip(now - 60_000L, FloatArray(SAMPLE_RATE * 3) { 0.8f })
        val speech = FakeSpeech()
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unconfirmed") }
        val ledger = AudioLedger(store)
        val convA = ledger.listConversations().single { clipA in it.clipIds }.id
        val convB = ledger.listConversations().single { clipB in it.clipIds }.id

        val deleteResult = store.deleteConversationAudio(convA, setOf(clipA))
        assertEquals(DeleteConversationAudioResult.DELETED, deleteResult)
        assertEquals(DeleteConversationAudioResult.NOT_FOUND, store.deleteConversationAudio(convA, setOf(clipA)))
        store.reload()

        assertFalse(store.exists(clipA))
        assertTrue(store.exists(clipB))
        assertEquals(listOf(convB), AudioLedger(store).listConversations().map { it.id })
    }

    @Test fun confirmingClipDoesNotAuthorizeLaterClipsAttachedToSameConversation() {
        val store = FakeAudioStore()
        val now = System.currentTimeMillis()
        val firstClip = store.addClip(now - 300_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        val speech = FakeSpeech()
        val published = mutableListOf<AudioPublication>()

        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        val ledger = AudioLedger(store)
        val convId = ledger.listConversations().single().id

        // Confirm batch 1, transcribe, and reload index from disk.
        ledger.confirmConversation(convId, setOf(firstClip))
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(listOf(firstClip), published.map { it.clipId })
        assertTrue(store.speakers().none { it.optBoolean("me") })

        store.reload()

        // Add a second clip 1 minute later (within 10-minute adjacency window -> attaches to same conversation).
        val laterClip = store.addClip(now - 240_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }

        val reloadedLedger = AudioLedger(store)
        val conv = reloadedLedger.listConversations().single()
        assertEquals(convId, conv.id)
        assertTrue(laterClip in conv.clipIds)
        // Later clip MUST NOT be transcribed without a new explicit confirmation or "me" voiceprint.
        assertEquals(listOf(firstClip), published.map { it.clipId })
        assertTrue(conv.hasUntranscribedClips)
        assertTrue(conv.untranscribedAudioAvailable)
        assertFalse(conv.userConfirmed)
        assertFalse(conv.transcribePending)
        assertTrue(store.speakers().none { it.optBoolean("me") })
    }

    @Test fun deleteRaceReportsAlreadyTranscribedAndSkipPreventsPublishWhenDeleteWins() {
        // Order A: background drain publishes first -> subsequent delete reports ALREADY_TRANSCRIBED without claiming DELETED.
        val storeA = FakeAudioStore()
        val now = System.currentTimeMillis()
        val clipA = storeA.addClip(now - 120_000L, FloatArray(SAMPLE_RATE * 3) { 0.2f })
        val speechA = FakeSpeech()
        val statuses = mutableListOf<Pair<String, ManualTranscriptionStatus?>>()
        AudioProcessor(storeA, Any(), speechA).drain({ true }) { error("Unconfirmed") }
        val ledgerA = AudioLedger(storeA)
        val convA = ledgerA.listConversations().single().id
        ledgerA.confirmConversation(convA, setOf(clipA))
        AudioProcessor(storeA, Any(), speechA).drain(
            allowed = { true },
            onManualStatus = { id, status -> statuses += id to status },
        ) { "rec:${it.clipId}" }
        assertEquals(listOf(convA to ManualTranscriptionStatus.RUNNING, convA to null), statuses)
        assertEquals(DeleteConversationAudioResult.ALREADY_TRANSCRIBED, storeA.deleteConversationAudio(convA, setOf(clipA)))
        assertEquals(listOf("rec:$clipA"), storeA.transcripts().map { it.getString("recordId") })

        // Order B: pending delete beats queued drain -> skipConversation stops publish and delete removes audio.
        val storeB = FakeAudioStore()
        val clipB = storeB.addClip(now - 120_000L, FloatArray(SAMPLE_RATE * 3) { 0.2f })
        val speechB = FakeSpeech()
        val publishedB = mutableListOf<AudioPublication>()
        AudioProcessor(storeB, Any(), speechB).drain({ true }) { error("Unconfirmed") }
        val ledgerB = AudioLedger(storeB)
        val convB = ledgerB.listConversations().single().id
        ledgerB.confirmConversation(convB, setOf(clipB))
        AudioProcessor(storeB, Any(), speechB).drain(
            allowed = { true },
            skipConversation = { it == convB },
        ) { publishedB += it; "rec:${it.clipId}" }
        assertTrue(publishedB.isEmpty())
        assertEquals(0, speechB.transcribeCalls)
        assertEquals(DeleteConversationAudioResult.DELETED, storeB.deleteConversationAudio(convB, setOf(clipB)))
        assertFalse(storeB.exists(clipB))
    }

    /** 2026-12-04: keeping only the half hour around the user's words was withdrawn; it drops a meeting they listen to. */
    @Test fun laterSpeechCannotSendAStoppedSessionButARecoverableMicGapMayContinueIt() {
        fun sent(previous: String?, current: String?, seconds: Int, gap: Long = 120_000): List<String> {
            val store = FakeAudioStore()
            val start = System.currentTimeMillis() - 1_000_000
            fun clip(at: Long, sample: Float, length: Int, session: String?, run: String) {
                val id = store.addClip(at, FloatArray(length * SAMPLE_RATE) { sample })
                val clip = store.clips().single { it.audioClipId() == id }
                store.saveClip(clip.put("dailySession", session).put("captureRun", run))
            }
            clip(start, .2f, 24, previous, "before")
            clip(start + 24_000 + gap, .8f, seconds, current, "after")
            store.reload()
            AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("No confirmed speaker") }
            AudioLedger(store).markMe(store.clips().last().getJSONArray("utterances").getJSONObject(0).getString("speaker"))
            store.reload()
            val sent = mutableListOf<String>()
            AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) {
                sent += store.clip(it.clipId)!!.getString("captureRun")
                "rec:${it.clipId}"
            }
            return sent
        }
        assertEquals(listOf("after"), sent("morning", "reopened", 20))
        assertEquals(listOf("after"), sent(null, "upgrade", 20))
        assertEquals(listOf("before", "after"), sent("continuous", "continuous", 20))
        assertEquals(listOf("before", "after"), sent(null, null, 20))
        assertEquals(listOf("after"), sent("continuous", "continuous", 20, 601_000))
        assertTrue(sent("continuous", "continuous", 19).isEmpty())
    }

    @Test fun aConversationTheUserSpeaksInIsTranscribedWhole() {
        val store = FakeAudioStore()
        val start = System.currentTimeMillis() - 5 * 3_600_000L
        val clips = (0..120 step 5).map { minute ->
            store.addClip(start + minute * 60_000L, FloatArray(SAMPLE_RATE * 25) { if (minute == 60) .8f else .2f })
        }
        AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("No voice confirmed yet") }
        AudioLedger(store).markMe(store.clips().single { it.getString("id") == clips[12] }
            .getJSONArray("utterances").getJSONObject(0).getString("speaker"))
        val published = mutableListOf<String>()
        AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { published += it.clipId; "rec:${it.clipId}" }

        assertEquals(clips, published)
        assertFalse(AudioLedger(store).listConversations().single().hasUntranscribedClips)
    }

    @Test fun noiseInATranscribedConversationIsNotListedAsUntranscribed() {
        val store = FakeAudioStore()
        val now = System.currentTimeMillis()
        val mine = store.addClip(now - 120_000L, FloatArray(SAMPLE_RATE * 25) { .8f })
        store.addClip(now - 60_000L, FloatArray(SAMPLE_RATE * 5) { .2f })
        AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("No voice confirmed yet") }
        AudioLedger(store).markMe(store.clips().first().getJSONArray("utterances").getJSONObject(0).getString("speaker"))
        val replies = ArrayDeque(listOf("虚构的一句话", "。"))
        AudioProcessor(store, Any(), FakeSpeech { replies.removeFirst() }).drain({ true }) { "rec:${it.clipId}" }

        val conversation = AudioLedger(store).listConversations().single()
        assertEquals(listOf("rec:$mine"), conversation.recordIds)
        assertFalse(conversation.hasUntranscribedClips)
        assertFalse(awaitsTranscript(store.clips().last(), AudioCleanupProtection()))
    }

    @Test fun onlySpeechThatMayStillBeTranscribedHoldsBackCleanup() {
        val clip = JSONObject().put("id", "c").put("conversation", "conv").put("start", 1_000L).put("samples", SAMPLE_RATE)
        fun heard(vararg done: Boolean) = clip.put("utterances", JSONArray(done.map { JSONObject().put("done", it) }))
        assertTrue(awaitsTranscript(clip, AudioCleanupProtection()))
        assertTrue(awaitsTranscript(heard(true, false), AudioCleanupProtection()))
        assertFalse(awaitsTranscript(heard(true, true), AudioCleanupProtection()))
        assertTrue(awaitsTranscript(heard(true, true), AudioCleanupProtection(busyConversations = setOf("conv"))))
    }

    @Test fun restoreIgnoredCandidatesReEnablesSkippedPlayableVoices() {
        val store = FakeAudioStore()
        val clipId = store.addClip(System.currentTimeMillis() - 60_000L, FloatArray(SAMPLE_RATE * 3) { 0.2f })
        AudioProcessor(store, Any(), FakeSpeech()).drain({ true }) { error("Unconfirmed") }
        val ledger = AudioLedger(store)
        val speakerId = store.speakers().single().getString("id")
        ledger.ignore(speakerId, true)
        assertTrue(store.speakers().single().optBoolean("ignored"))

        assertEquals(1, ledger.restoreIgnoredCandidates())
        assertFalse(store.speakers().single().optBoolean("ignored"))
        assertTrue(store.exists(clipId))
    }

    @Test fun retryAfterFailureDoesNotExpandAuthorizationToLaterClips() {
        val store = FakeAudioStore()
        val now = System.currentTimeMillis()
        val firstClip = store.addClip(now - 300_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        var shouldFailAsr = false
        val speech = FakeSpeech {
            if (shouldFailAsr) throw IllegalStateException("Injected ASR failure")
            "失败后重试的首批转写"
        }
        val published = mutableListOf<AudioPublication>()

        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        val ledger = AudioLedger(store)
        val conv = ledger.listConversations().single()
        assertEquals(listOf(firstClip), conv.untranscribedClipIds)

        // Confirm first clip, inject ASR failure, reload index.
        ledger.confirmConversation(conv.id, conv.untranscribedClipIds.toSet())
        shouldFailAsr = true
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[conv.id])
        store.reload()

        // A second clip arrives 1 minute later and attaches to the same conversation without "me" voice.
        val laterClip = store.addClip(now - 240_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        shouldFailAsr = true
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }

        // User taps Retry -> must ONLY re-queue previously confirmed clip, NEVER authorize laterClip!
        val reloaded = AudioLedger(store)
        val retriedIds = reloaded.retryConfirmedClips(conv.id, recordingEnabled = true)
        assertEquals(setOf(firstClip), retriedIds)
        store.reload()

        shouldFailAsr = false
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(listOf(firstClip), published.map { it.clipId })
        assertTrue(store.speakers().none { it.optBoolean("me") })

        val after = AudioLedger(store).listConversations().single()
        assertEquals(conv.id, after.id)
        assertEquals(listOf(laterClip), after.untranscribedClipIds)
        assertTrue(after.hasUntranscribedClips)
        assertFalse(after.userConfirmed)
        assertFalse(after.transcribePending)
    }

    @Test fun confirmingExplicitClipSetDoesNotSweepInInterleavedAttachedClip() {
        val store = FakeAudioStore()
        val now = System.currentTimeMillis()
        val firstClip = store.addClip(now - 300_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        val speech = FakeSpeech()
        val published = mutableListOf<AudioPublication>()

        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        val ledger = AudioLedger(store)
        val uiSnapshot = ledger.listConversations().single()
        val selectedClipIds = uiSnapshot.untranscribedClipIds.toSet()
        assertEquals(setOf(firstClip), selectedClipIds)

        // Before the user's confirm executes on worker, a second clip gets analyzed and attached to the same conversation.
        val interleavedClip = store.addClip(now - 240_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }

        // Confirming with the UI snapshot's explicit clipIds only authorizes firstClip.
        val authorized = ledger.confirmConversation(uiSnapshot.id, selectedClipIds)
        assertEquals(setOf(firstClip), authorized)
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(listOf(firstClip), published.map { it.clipId })

        val after = ledger.listConversations().single()
        assertEquals(listOf(interleavedClip), after.untranscribedClipIds)
        assertTrue(after.hasUntranscribedClips)
        assertFalse(after.userConfirmed)
    }

    @Test fun partiallyTranscribedConversationTracksUntranscribedTimeRangeAcrossMidnight() {
        val store = FakeAudioStore()
        val zone = java.time.ZoneId.systemDefault()
        val clipAStart = java.time.LocalDateTime.of(2026, 11, 25, 23, 55, 0).atZone(zone).toInstant().toEpochMilli()
        val clipBStart = java.time.LocalDateTime.of(2026, 11, 26, 0, 2, 0).atZone(zone).toInstant().toEpochMilli()
        val clipA = store.addClip(clipAStart, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        val speech = FakeSpeech()
        val published = mutableListOf<AudioPublication>()

        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        val ledger = AudioLedger(store)
        val convId = ledger.listConversations().single().id
        ledger.confirmConversation(convId, setOf(clipA))
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }

        // Clip B attaches across midnight (7 min later) and stays untranscribed.
        val clipB = store.addClip(clipBStart, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }

        val conv = ledger.listConversations().single()
        assertEquals(convId, conv.id)
        assertEquals(listOf(clipB), conv.untranscribedClipIds)
        assertEquals(clipBStart, conv.untranscribedStart)
        assertEquals(clipBStart + 5_000L, conv.untranscribedEnd)
        assertEquals(
            java.time.LocalDate.of(2026, 11, 26),
            java.time.Instant.ofEpochMilli(conv.untranscribedStart!!).atZone(zone).toLocalDate(),
        )

        // Sample preview and deletion target clip B (Day 2), leaving clip A's published transcript intact.
        val sample = pickConversationSample(store.clips(), convId, store::exists, untranscribedOnly = true)
        assertEquals(clipB, sample?.clipId)
        assertEquals(DeleteConversationAudioResult.DELETED, store.deleteConversationAudio(convId, setOf(clipB)))
        assertFalse(store.exists(clipB))
        assertEquals(listOf("rec:$clipA"), store.transcripts().map { it.getString("recordId") })
    }

    @Test fun expiredFailedClipClearsPendingStateSoRemainingNewClipCanBeConfirmed() {
        val store = FakeAudioStore()
        val now = System.currentTimeMillis()
        val clip1 = store.addClip(now - 300_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        var failAsr = true
        val speech = FakeSpeech {
            if (failAsr) throw IllegalStateException("ASR error")
            "第二段新确认的转写"
        }
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Unconfirmed") }
        val ledger = AudioLedger(store)
        val convId = ledger.listConversations().single().id
        ledger.confirmConversation(convId, setOf(clip1))
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Should fail ASR") }

        // A second clip attaches, then the old failed clip expires and its PCM disappears.
        val clip2 = store.addClip(now - 240_000L, FloatArray(SAMPLE_RATE * 5) { 0.2f })
        AudioProcessor(store, Any(), speech).drain({ true }) { error("Should fail ASR on clip1") }
        store.dropPcm(clip1)
        store.reload()

        val afterExpiry = AudioLedger(store).listConversations().single()
        assertEquals(convId, afterExpiry.id)
        assertFalse(afterExpiry.transcribePending)
        assertFalse(afterExpiry.userConfirmed)
        assertTrue(afterExpiry.untranscribedAudioAvailable)
        assertEquals(listOf(clip2), afterExpiry.untranscribedClipIds)
        assertTrue(AudioLedger(store).pendingTranscriptionStatuses().isEmpty())

        // User can explicitly confirm clip2 now that clip1 expired.
        AudioLedger(store).confirmConversation(convId, afterExpiry.untranscribedClipIds.toSet())
        failAsr = false
        val published = mutableListOf<AudioPublication>()
        AudioProcessor(store, Any(), speech).drain({ true }) { published += it; "rec:${it.clipId}" }
        assertEquals(listOf(clip2), published.map { it.clipId })
    }
}
