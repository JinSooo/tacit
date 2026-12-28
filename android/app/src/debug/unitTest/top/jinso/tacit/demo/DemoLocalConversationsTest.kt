package top.jinso.tacit.demo

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioErasureStore
import top.jinso.tacit.audio.AudioLedger
import top.jinso.tacit.audio.AudioRetryRejected
import top.jinso.tacit.audio.DeleteConversationAudioResult
import top.jinso.tacit.audio.ManualTranscriptionStatus
import top.jinso.tacit.audio.audioClipId
import top.jinso.tacit.audio.objects
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.ConversationTranscript
import top.jinso.tacit.ui.availablePointSources
import top.jinso.tacit.ui.readableConversation
import java.time.Instant
import java.time.ZoneOffset

class DemoLocalConversationsTest {
    private val zone = ZoneOffset.UTC
    private val batch = DemoBatch.create(Instant.parse("2026-01-01T12:30:00Z"), zone)
    private val history = FakeHistory()
    private val audio = FakeAudio()
    private val demo get() = DemoLocalConversations(history, audio, audio::add)
    private var remembered = false

    private fun seed(captureActive: Boolean = false, retainedFileIds: Set<String> = audio.pcm.keys) =
        demo.seed(batch, zone, captureActive, { retainedFileIds }) { remembered = true }

    @Test fun refusesPairedDevice() {
        history.paired = true
        assertEquals("A computer pairing is present", seed())
        assertFalse(remembered)
        assertTrue(history.records.isEmpty())
        assertTrue(audio.clips().isEmpty())
    }

    @Test fun refusesExistingTranscriptEvenWithoutItsOriginalAudio() {
        val id = requireNotNull(history.ingest(otherRecording(), zone))
        assertEquals("Non-demo recordings are present", seed())
        assertFalse(remembered)
        assertEquals(setOf(id), history.records.keys)
        assertTrue(audio.clips().isEmpty())
    }

    @Test fun refusesExistingRawClipAndUnreadableAudioFile() {
        assertEquals("Non-demo recordings are present", seed(retainedFileIds = setOf("unreadable")))
        audio.add(ShortArray(1), batch.retryStart, "other-clip")
        assertEquals("Non-demo recordings are present", seed(retainedFileIds = emptySet()))
        assertFalse(remembered)
        assertTrue(history.records.isEmpty())
        assertEquals(setOf("other-clip"), audio.pcm.keys)
    }

    @Test fun refusesActiveCapture() {
        assertEquals("Microphone capture is active", seed(captureActive = true))
        assertFalse(remembered)
        assertTrue(history.records.isEmpty())
    }

    @Test fun repeatedSeedKeepsTheSameRecordsSummariesAndAudio() {
        assertNull(seed())
        assertTrue(remembered)
        val records = history.records.toMap()
        val summaries = history.summaries.toMap()
        val audioIndex = audio.index.toString()
        val clipId = audio.pcm.keys.single()
        assertEquals(2, records.size)
        assertEquals(2, summaries.size)
        audio.reload()
        assertNull(seed())
        assertEquals(records, history.records)
        assertEquals(summaries, history.summaries)
        assertEquals(audioIndex, audio.index.toString())
        assertEquals(setOf(clipId), audio.pcm.keys)
    }

    @Test fun interruptedSeedReusesTheRecordAlreadyWritten() {
        history.failNextSummary = true
        assertThrows(IllegalStateException::class.java) { seed() }
        val first = history.records.keys.single()
        audio.reload()
        assertNull(seed())
        assertEquals(2, history.records.size)
        assertTrue(first in history.records)
        assertEquals(2, history.summaries.size)
        assertEquals(1, audio.clips().size)
    }

    @Test fun clearRemovesOnlyOwnedRecordsAndAllowsAFreshBatch() {
        assertNull(seed())
        val otherId = requireNotNull(history.ingest(otherRecording(), zone))
        val otherRecord = requireNotNull(history.record(otherId))
        val otherSummary = demoConversationFixtures.first().summaryFor(otherRecord)
        history.saveSummary(otherSummary)
        audio.add(ShortArray(1), batch.retryStart, "other-clip")
        audio.index.getJSONArray("transcripts").put(
            JSONObject().put("clipId", "other-clip").put("recordId", otherId),
        )
        assertNull(demo.clear(batch) {})
        assertNull(demo.clear(batch) {})
        assertEquals(mapOf(otherId to otherRecord), history.records)
        assertEquals(mapOf(otherId to otherSummary), history.summaries)
        assertEquals(setOf("other-clip"), audio.pcm.keys)
        assertEquals(otherId, audio.transcripts().single().getString("recordId"))

        history.delete(otherId)
        audio.erase(setOf("other-clip"), { false }, { true })
        val nextBatch = DemoBatch.create(Instant.ofEpochMilli(batch.retryStart), zone)
        assertNull(demo.seed(nextBatch, zone, false, { emptySet() }) {})
        assertEquals(2, history.records.size)
        assertEquals(setOf(nextBatch.clipId("retry")), audio.pcm.keys)
    }

    @Test fun clearPreservesCorrectionsAddedByAUser() {
        assertNull(seed())
        history.corrected += history.records.keys.first()
        assertEquals("A demo transcript has a correction", demo.clear(batch) {})
        assertEquals(2, history.records.size)
        assertEquals(1, audio.clips().size)
    }

    @Test fun summarySourcesResolveToReadablePassagesInTheSavedTranscript() {
        assertNull(seed())
        val fallback = history.records.mapValues { (_, record) -> record.body }
        val rendered = AudioLedger(audio).renderDetails(fallback)
        val scenes = AudioLedger(audio).listConversations()
        assertEquals(history.records.keys, scenes.flatMap { it.recordIds }.toSet())
        for ((id, summary) in history.summaries) {
            val record = history.records.getValue(id)
            val transcript = ConversationTranscript(record, record)
            val passages = readableConversation(listOf(transcript), rendered).flatMap { it.sentences }.mapNotNull { it.source }.toSet()
            val sources = requireNotNull(summary.pointSources)
            assertEquals(summary.points.size, sources.size)
            assertEquals(sources, availablePointSources(sources, mapOf(id to transcript)))
            assertTrue(sources.all { it.size in 1..2 })
            assertTrue(sources.flatten().all { it in passages })
        }
        val chinese = history.summaries.values.single { it.points.size == 3 }
        val chineseRecord = history.records.getValue(chinese.id)
        assertTrue(chineseRecord.body.lines().size in 12..20)
        assertTrue(requireNotNull(chinese.pointSources).flatten().any { it.lineIndex >= 14 })
        assertEquals(2, history.summaries.values.single { it.id != chinese.id }.points.size)
    }

    @Test fun failedClipSurvivesReloadAndUsesTheNormalRetryChecks() {
        assertNull(seed())
        audio.reload()
        val ledger = AudioLedger(audio)
        val id = audio.pcm.keys.single()
        val scene = ledger.listConversations().single { it.id == id }
        assertTrue(scene.transcribePending)
        assertTrue(scene.hasUntranscribedClips)
        assertEquals(listOf(id), scene.untranscribedClipIds)
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[id])
        val rejection = assertThrows(AudioRetryRejected::class.java) {
            ledger.retryConfirmedClips(id, recordingEnabled = false)
        }
        assertEquals(R.string.recording_disabled, rejection.messageId)
        assertEquals(ManualTranscriptionStatus.FAILED, ledger.pendingTranscriptionStatuses()[id])
        assertEquals(setOf(id), ledger.retryConfirmedClips(id, recordingEnabled = true))
        assertEquals(ManualTranscriptionStatus.QUEUED, ledger.pendingTranscriptionStatuses()[id])
    }

    private fun otherRecording() = Draft(
        Sources.AUDIO, "Another fictional recording", "我：这条用于测试清除的范围。",
        start = batch.retryStart, end = batch.retryStart + 1000, sourceRef = "audio:other-clip", method = "asr",
    )

    private class FakeHistory : DemoHistory {
        val records = linkedMapOf<String, HistoryRecord>()
        val summaries = linkedMapOf<String, ConversationSummary>()
        val corrected = mutableSetOf<String>()
        private val refs = linkedMapOf<String, String?>()
        private val tombstones = mutableSetOf<String?>()
        private var nextId = 0
        var paired = false
        var failNextSummary = false

        override fun paired() = paired
        override fun audioRefs() = refs.toMap()
        override fun audioRef(clipId: String) = "audio:$clipId"
        override fun ingest(draft: Draft, offset: ZoneOffset): String? {
            if (draft.sourceRef in tombstones) return null
            val id = "record-${++nextId}"
            refs[id] = draft.sourceRef
            records[id] = HistoryRecord(id, draft.source, draft.title, draft.body, draft.start, draft.end,
                draft.app, "normal", null, 0)
            return id
        }
        override fun record(id: String) = records[id]
        override fun summaryRecordIds() = summaries.values.flatMap { it.recordIds }.toSet()
        override fun saveSummary(summary: ConversationSummary): Boolean {
            if (failNextSummary) {
                failNextSummary = false
                return false
            }
            summaries[summary.id] = summary
            return true
        }
        override fun hasCorrection(id: String) = id in corrected
        override fun delete(id: String) {
            tombstones += refs.remove(id)
            records.remove(id)
            summaries.remove(id)
        }
    }

    private class FakeAudio : AudioErasureStore {
        val pcm = mutableMapOf<String, ShortArray>()
        private val clipRows = linkedMapOf<String, String>()
        private var head = JSONObject().toString()
        var index = JSONObject()
            private set
        private var clips = linkedMapOf<String, JSONObject>()

        fun reload() {
            index = JSONObject(head)
            clips = clipRows.mapValuesTo(linkedMapOf()) { (_, row) -> JSONObject(row) }
        }
        fun add(samples: ShortArray, start: Long, id: String) {
            pcm[id] = samples
            val row = JSONObject().put("id", id).put("start", start).put("samples", samples.size)
                .put("analyzed", false).put("utterances", JSONArray())
            clips[id] = row
            saveClip(row)
        }
        override fun clips() = clips.values.toList()
        override fun speakers() = emptyList<JSONObject>()
        override fun transcripts() = index.optJSONArray("transcripts")?.objects().orEmpty()
        override fun addSpeaker(speaker: JSONObject) = error("Demo audio has no voices")
        override fun addTranscript(row: JSONObject) {
            (index.optJSONArray("transcripts") ?: JSONArray().also { index.put("transcripts", it) }).put(row)
        }
        override fun conversations() = index.optJSONArray("conversations")?.objects().orEmpty()
        override fun addConversation(conversation: JSONObject) {
            (index.optJSONArray("conversations") ?: JSONArray().also { index.put("conversations", it) }).put(conversation)
        }
        override fun localVoiceState(): JSONObject? = null
        override fun setLocalVoiceState(state: JSONObject?) = error("Demo audio has no voices")
        override fun exists(id: String) = id in pcm
        override fun pcm(id: String) = pcm.getValue(id).map { it / 32768f }.toFloatArray()
        override fun save(vararg clips: JSONObject) = commit(clips.toList())
        override fun commit(clips: Collection<JSONObject>, speakers: Collection<JSONObject>) {
            head = index.toString()
            clips.forEach(::saveClip)
        }
        override fun saveClip(clip: JSONObject) {
            clipRows[clip.audioClipId()] = clip.toString()
        }
        override fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean,
            removeTranscript: (JSONObject) -> Boolean) {
            for (id in clipIds) {
                clips.remove(id)
                clipRows.remove(id)
                pcm.remove(id)
            }
            index.put("transcripts", JSONArray(transcripts().filterNot(removeTranscript)))
            save()
        }
        override fun prune(days: Int): Unit = error("Unexpected prune")
        override fun discard(clipId: String): Unit = error("Unexpected discard")
        override fun saveSpeakers(speakers: Collection<JSONObject>): Unit = error("Unexpected speaker write")
        override fun silenceSamples(id: String, ranges: List<IntRange>): Boolean = error("Unexpected PCM edit")
        override fun deleteConversationAudio(conversationId: String, clipIds: Set<String>): DeleteConversationAudioResult =
            error("Unexpected conversation deletion")
    }
}
