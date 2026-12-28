package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.OperationJournal
import java.io.IOException
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class AudioBoundaryTest {
    private val at = 1_800_000_000_000L
    private val block = SAMPLE_RATE * AUDIO_CLIP_SECONDS
    private val disk = UntranscribedConversationTest.FakeAudioStore()
    private val voice = floatArrayOf(1f, 0f)
    private var run: String? = "fictional-session"
    private var elapsed = 100_000L
    private val decoded = mutableListOf<FloatArray>()
    private val published = mutableListOf<AudioPublication>()
    private val detectors = mutableListOf<SampleSpeechDetector>()
    private val pendingWrites = PendingAudioWrites()
    private var onsetSamples = 1
    /** False leaves the last block unanalyzed, as when the process dies before it gets there. */
    private var quietEnds = true

    private val anchorId = disk.addClip(at - 30_000, FloatArray(block) { 3f })

    init {
        val anchor = disk.clips().single { it.audioClipId() == anchorId }
        anchor.put("analyzed", true).put("utterances", JSONArray().put(JSONObject().put("start", 0)
            .put("length", SAMPLE_RATE * 21).put("speaker", "fictional-speaker").put("done", true)))
        val me = JSONObject().put("id", "fictional-speaker").putVector("vector", voice)
            .put("me", true).put("seconds", 21).put("segments", 1).put("conversations", JSONArray())
        disk.addSpeaker(me)
        disk.commit(listOf(anchor), listOf(me))
    }

    private fun capture(start: Long, pcm: FloatArray, session: String = "fictional-session",
        captured: Long? = null): JSONObject {
        val id = disk.addClip(start, pcm)
        return disk.clips().single { it.audioClipId() == id }.put("captureRun", session).also {
            if (captured != null) it.put("captureElapsed", captured)
            disk.saveClip(it)
        }
    }

    private fun process(store: AudioStore = disk, log: OperationJournal? = null, publish: (AudioPublication) -> String? = {
        published += it
        "record:${it.clipId}"
    }): DeferredAudioAnalysis? {
        val engine = object : SpeechEngine {
            override fun segments(pcm: FloatArray): List<VoiceSegment> = error("Expected streaming analysis")
            override fun detector() = SampleSpeechDetector(onsetSamples, quietEnds).also { detectors += it }
            override fun embedding(samples: FloatArray) = voice
            override fun transcribe(samples: FloatArray): String {
                decoded += samples.copyOf()
                return samples.asSequence().filter { it != 0f }.distinct().joinToString(" ") {
                    when (it) {
                        1f -> "amber"
                        2f -> "notebook"
                        3f -> "violet"
                        else -> error("Unknown synthetic speech")
                    }
                }
            }
        }
        return AudioProcessor(store, Any(), engine, pendingWrites = pendingWrites, journal = { log?.it() }).drain({ true },
            waitForNext = { pendingWrites.deadline(it, run, 1, elapsed) }, publish = publish)
    }

    private fun first(length: Int = 4800) =
        capture(at, FloatArray(block).apply { fill(1f, block - length) }, captured = elapsed)
    private fun next(length: Int = 4800, size: Int = block, offset: Long = 30_000, session: String = "fictional-session",
        keepRecording: Boolean = true) =
        capture(at + offset, FloatArray(size).apply { fill(2f, 0, length) }, session,
            captured = elapsed.takeIf { keepRecording })

    @Test fun crossBoundarySentenceHasOneDecodeTheOriginalStartAndTwoPlayableRanges() {
        val first = first()
        val next = next()
        process()
        val output = published.single()
        val clock = Instant.ofEpochMilli(at + 29_700).atZone(ZoneId.systemDefault())
            .format(DateTimeFormatter.ofPattern("HH:mm:ss"))
        assertEquals(first.audioClipId(), output.clipId)
        assertEquals(at + 30_300L, output.end)
        assertEquals("[$clock] 我：amber notebook", output.body)
        val expected = FloatArray(9600) { if (it < 4800) 1f else 2f }
        assertArrayEquals(expected, decoded.single(), 0f)
        val record = "record:${output.clipId}"
        fun playable() = AudioLedger(disk).renderDetails(mapOf(record to output.body), now = at + 60_000,
            hasPlayableRecord = { id, row -> id == output.clipId && row == record }).getValue(record)
        val target = playable().audio.getValue(0).audio
        assertEquals(TranscriptAudio(record, output.clipId, 0, block - 4800, block,
            AudioContinuation(next.audioClipId(), 4800)), target)
        assertArrayEquals(expected, disk.joinAudio(disk.pcm(target.clipId), target.startSample,
            target.endSample, target.continuation), 0f)
        disk.dropPcm(next.audioClipId())
        assertTrue(playable().audio.isEmpty())
        assertEquals("我：amber notebook", playable().body)
    }

    @Test fun aShortUntranscribedPreviewIncludesOnlyItsVerifiedTailInTheNextFile() {
        val owner = first().put("dailySession", "new")
        val tail = next(size = 4800, keepRecording = false).put("dailySession", "new")
        run = null
        process()
        assertTrue(published.isEmpty())
        val ledger = AudioLedger(disk)
        val row = ledger.listConversations().single { owner.audioClipId() in it.clipIds }
        assertEquals(listOf(owner.audioClipId()), row.untranscribedClipIds)
        fun preview() = requireNotNull(ledger.conversationSample(row.id, disk.clips(), row.untranscribedClipIds.toSet()))
        val picked = preview()
        assertEquals(tail.audioClipId(), picked.tail?.clipId)
        assertArrayEquals(FloatArray(9600) { if (it < 4800) 1f else 2f }, picked.read(disk), 0f)
        assertEquals(200, pickConversationSample(disk.clips(), row.id, disk::exists, maxSamples = 5000)?.tail?.samples)
        tail.put("dailySession", "another")
        assertNull(preview().tail)
        assertEquals(4800, preview().read(disk).size)
    }

    @Test fun aFinalThreeTenthsFileCanFinishAnOtherwiseDiscardedShortPhrase() {
        first()
        next(size = 4800, keepRecording = false)
        run = null
        process()
        assertEquals(9600, decoded.single().size)
        assertEquals(1, published.size)
    }

    @Test fun silenceAtTheBoundaryStillProducesTwoIndependentUtterances() {
        capture(at, FloatArray(block).apply { fill(1f, 27 * SAMPLE_RATE, 29 * SAMPLE_RATE) })
        capture(at + 30_000, FloatArray(block).apply { fill(2f, SAMPLE_RATE, SAMPLE_RATE * 2) })
        process()
        assertEquals(listOf(2 * SAMPLE_RATE, SAMPLE_RATE), decoded.map { it.size })
        assertEquals(2, published.size)
        assertNull(disk.transcripts().first().getJSONArray("utterances").getJSONObject(0).audioContinuation())
    }

    @Test fun aTimeGapOrDifferentCaptureRunNeverJoinsTwoShortSounds() {
        first()
        next(offset = 30_001)
        capture(at + 60_001, FloatArray(block).apply { fill(1f, block - 4800) })
        capture(at + 90_001, FloatArray(block).apply { fill(2f, 0, 4800) }, "different-session")
        process()
        assertEquals(3, detectors.size)
        assertTrue(decoded.isEmpty())
        assertTrue(published.isEmpty())
    }

    @Test fun continuousSpeechIsDecodedInBoundedSlicesWithNoOverlapAcrossFiles() {
        capture(at, FloatArray(block) { 1f })
        capture(at + 30_000, FloatArray(block) { 2f })
        process()
        assertEquals(3, decoded.size)
        assertTrue(decoded.all { it.size <= MAX_OPEN_VOICE_SAMPLES + VAD_FRAME_SAMPLES })
        assertArrayEquals(FloatArray(block * 2) { if (it < block) 1f else 2f },
            decoded.flatMap { it.asIterable() }.toFloatArray(), 0f)
        assertEquals(2, published.size)
    }

    @Test fun aLiveTailWaitsThenJoinsWhenItsSuccessorArrives() {
        val first = first()
        assertEquals(DeferredAudioAnalysis(first.audioClipId(), 131_000), process())
        assertFalse(first.getBoolean("analyzed"))
        assertTrue(decoded.isEmpty())
        assertEquals(0, detectors.sumOf { it.flushes })
        elapsed += 30_000
        next()
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.single().body.endsWith("amber notebook"))
    }

    private fun trackReads(reads: MutableList<FloatArray>) = object : AudioStore by disk {
        override fun pcm(id: String) = disk.pcm(id).also { reads += it }
    }

    @Test fun aSilentLiveBlockIsReadOnlyOnceAndCleared() {
        capture(at, FloatArray(block), captured = elapsed)
        val reads = mutableListOf<FloatArray>()
        assertNull(process(trackReads(reads)))
        assertEquals(1, reads.size)
        assertTrue(published.isEmpty())
    }

    @Test fun deletionBetweenTheTailProbeAndAnalysisDiscardsAndClearsTheSamples() {
        val first = capture(at, FloatArray(block).apply { fill(1f, 0, SAMPLE_RATE) }, captured = elapsed)
        val reads = mutableListOf<FloatArray>()
        val store = object : AudioStore by disk {
            override fun pcm(id: String) = disk.pcm(id).also {
                reads += it
                disk.dropPcm(id)
            }
        }
        assertNull(process(store))
        assertFalse(first.getBoolean("analyzed"))
        assertTrue(published.isEmpty())
        assertTrue(reads.single().all { it == 0f })
    }

    @Test fun anOpenSentenceNeverKeepsTheDecodedProbeWhileWaitingForTheNextBlock() {
        val first = first()
        val reads = mutableListOf<FloatArray>()
        val wait = process(trackReads(reads))
        assertEquals(first.audioClipId(), wait?.clipId)
        assertTrue(reads.single().all { it == 0f })
        assertTrue(published.isEmpty())
    }

    // 2026-12-17: 30 of the 37 seconds between a saved block and its text were spent waiting for the next block,
    // even when the speaker had already finished.
    @Test fun aBlockThatEndsInSilenceIsTranscribedWithoutWaitingForItsSuccessor() {
        val first = capture(at, FloatArray(block).apply { fill(1f, 20 * SAMPLE_RATE, 25 * SAMPLE_RATE) }, captured = elapsed)
        val reads = mutableListOf<FloatArray>()
        assertNull(process(trackReads(reads)))
        assertEquals("One read for VAD and one for publication", 2, reads.size)
        assertTrue(reads.all { block -> block.all { it == 0f } })
        assertEquals(first.audioClipId(), published.single().clipId)
        assertEquals(5 * SAMPLE_RATE, decoded.single().size)

        elapsed += 30_000
        next(length = SAMPLE_RATE)
        assertNull(process())
        assertEquals(listOf(5 * SAMPLE_RATE, SAMPLE_RATE), decoded.map { it.size })
        assertTrue(published.last().body.endsWith("notebook"))
    }

    @Test fun aSentenceJustBegunAtTheEndStillWaitsForTheRestOfIt() {
        val first = capture(at, FloatArray(block).apply {
            fill(3f, 0, 5 * SAMPLE_RATE)
            fill(1f, block - 1600)
        }, captured = elapsed)
        assertEquals(first.audioClipId(), process()?.clipId)
        assertTrue(published.isEmpty())
        next(length = SAMPLE_RATE)
        process()
        assertEquals(listOf(5 * SAMPLE_RATE, SAMPLE_RATE + 1600), decoded.map { it.size })
        assertTrue(published.first().body.endsWith("amber notebook"))
    }

    @Test fun speechAcrossABlockClosedEarlyIsJoinedLikeAnyOther() {
        val size = 12 * SAMPLE_RATE
        capture(at, FloatArray(size).apply { fill(1f, size - 4800) }, captured = elapsed)
        assertNotNull(process())
        next(offset = 12_000)
        process()
        assertArrayEquals(FloatArray(9600) { if (it < 4800) 1f else 2f }, decoded.single(), 0f)
        assertEquals(1, published.size)
    }

    @Test fun deletingASentenceAlsoRemovesATailThatWasAnalyzedAtOnce() {
        for (transcribed in listOf(true, false)) {
            markMe(transcribed)
            val a = first()
            elapsed += 30_000
            val b = next()
            assertNull(process())
            assertTrue(b.getBoolean("analyzed"))
            assertTrue(disk.exists(b.audioClipId()))
            if (transcribed) disk.eraseRemoteRecords(setOf("wire-${a.audioClipId()}")) { "wire-$it" }
            else assertEquals(DeleteConversationAudioResult.DELETED, disk.deleteConversationAudio(a.getString("conversation"), setOf(a.audioClipId())))
            disk.reload()
            assertFalse(disk.exists(a.audioClipId()))
            assertFalse(disk.exists(b.audioClipId()))
            assertTrue(disk.clips().none { it.audioClipId() == b.audioClipId() })
        }
    }

    @Test fun ownWordsFromADeletedBlockAreErasedWithIt() {
        // Without the anchor the user has said far less than 20 s, so only their own words are recognized.
        disk.discard(anchorId)
        val a = first()
        val b = next()
        run = null
        process()
        fun words() = AudioLedger(disk).listConversations().flatMap { it.untranscribedInfo?.ownWords.orEmpty() }
        assertEquals(listOf(OwnWords(at + 29_700, at + 30_300, "amber notebook")), words())
        assertTrue(published.isEmpty())

        disk.eraseRemoteRecords(setOf("wire-${b.audioClipId()}")) { "wire-$it" }
        disk.reload()
        assertTrue(words().isEmpty())
        assertFalse(disk.clips().single { it.audioClipId() == a.audioClipId() }.toString().contains("notebook"))
        process()
        assertEquals("only the half that is still here", listOf("amber"), words().map { it.text })
    }

    @Test fun aDamagedFileOrAFullDiskOnlyCostsTheDraft() {
        disk.discard(anchorId)
        first()
        val b = next()
        run = null
        for (broken in listOf(object : AudioStore by disk {
            // Readable while it was analyzed, damaged when the draft needs its part of the sentence.
            override fun pcm(id: String) = if (id == b.audioClipId() && b.getBoolean("analyzed")) throw CorruptAudioFile() else disk.pcm(id)
        }, object : AudioStore by disk {
            override fun saveClip(clip: JSONObject) =
                if (clip.toString().contains("amber")) throw IOException("synthetic full disk") else disk.saveClip(clip)
        })) process(broken)
        assertTrue(published.isEmpty())
        assertTrue(disk.clips().all { it.canAttemptAudio() && it.optInt(AUDIO_FAILURES) == 0 })
        disk.reload()
        process()
        assertEquals(listOf("amber notebook"), AudioLedger(disk).listConversations()
            .flatMap { it.untranscribedInfo?.ownWords.orEmpty() }.map { it.text })
    }

    @Test fun timeoutOrStopFlushesEvenWithoutAnotherFile() {
        val first = first(length = SAMPLE_RATE)
        assertNotNull(process())
        elapsed = 131_000
        assertNull(process())
        assertEquals(SAMPLE_RATE, decoded.single().size)
        assertEquals(first.audioClipId(), published.single().clipId)

        val last = capture(at + 60_000, FloatArray(block).apply { fill(3f, block - SAMPLE_RATE) }, captured = elapsed)
        assertNotNull(process())
        run = null
        assertNull(process())
        assertEquals(last.audioClipId(), published.last().clipId)
        assertTrue(published.last().body.endsWith("violet"))
    }

    @Test fun removingTheOwnerBeforeAnalyzingItsSuccessorDoesNotResurrectItsTail() {
        quietEnds = false
        val first = first()
        elapsed += 30_000
        val next = next(length = SAMPLE_RATE)
        assertEquals(next.audioClipId(), process()?.clipId)
        assertEquals(1, decoded.size)
        disk.discard(first.audioClipId())
        disk.reload()
        run = null
        process()
        assertEquals(1, decoded.size)
        assertEquals(1, published.size)
        assertFalse(disk.exists(next.audioClipId()))
    }

    @Test fun restartAfterStagingTheSuccessorPrefixReplaysTheUncommittedPairExactlyOnce() {
        val first = first()
        val next = next()
        val interrupted = object : AudioStore by disk {
            override fun saveAnalysis(clip: JSONObject, voices: Set<JSONObject>, attached: JSONObject?) {
                if (clip.audioClipId() == first.audioClipId()) throw IOException("fixture interruption")
                disk.saveAnalysis(clip, voices, attached)
            }
        }
        assertThrows(IOException::class.java) { process(interrupted) }
        disk.reload()
        assertEquals(AudioContinuation(first.audioClipId(), 4800),
            disk.clips().single { it.audioClipId() == next.audioClipId() }.audioContinuation("previousAudio"))
        assertFalse(disk.clips().single { it.audioClipId() == first.audioClipId() }.getBoolean("analyzed"))
        assertTrue(decoded.isEmpty())
        process()
        disk.reload()
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.single().body.endsWith("amber notebook"))
    }

    @Test fun restartAfterWaitingAndAfterPublicationDoesNotDecodeTheSameAudioTwice() {
        first()
        assertNotNull(process())
        disk.reload()
        elapsed += 30_000
        next()
        process()
        disk.reload()
        run = null
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.single().body.endsWith("amber notebook"))
    }

    @Test fun preparedTextCannotPublishIfItsSecondFileWasRemovedDuringRestart() {
        first()
        val next = next()
        assertThrows(IOException::class.java) { process { throw IOException("fixture publication interrupted") } }
        disk.dropPcm(next.audioClipId())
        disk.reload()
        run = null
        process()
        assertEquals(1, decoded.size)
        assertTrue(published.isEmpty())
    }

    @Test fun liveConfirmationOfAStillLetsBToCPublishWhenTheUserIsRecognized() {
        val a = first()
        elapsed += 30_000
        val b = capture(at + 30_000, FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, block - 4800)
        }, captured = elapsed)
        markMe(false)
        assertEquals(b.audioClipId(), process()?.clipId)
        val ledger = AudioLedger(disk)
        val conversation = ledger.listConversations().single()
        assertEquals(setOf(a.audioClipId()), ledger.confirmConversation(conversation.id, conversation.untranscribedClipIds.toSet()))
        assertTrue(ledger.listConversations().single().userConfirmed)
        assertFalse(b.getBoolean("analyzed"))

        val c = capture(at + 60_000, FloatArray(block).apply { fill(2f, 0, 4800) })
        disk.reload()
        process()
        assertEquals(listOf(a.audioClipId()), published.map { it.clipId })
        assertTrue(published.single().body.endsWith("amber notebook"))
        val waiting = ledger.listConversations().single()
        assertEquals(listOf(b.audioClipId()), waiting.untranscribedClipIds)
        assertFalse(waiting.userConfirmed)
        assertFalse(waiting.transcribePending)

        markMe(true)
        process()
        assertEquals(listOf(a.audioClipId(), b.audioClipId()), published.map { it.clipId })
        assertTrue(published.last().body.endsWith("violet notebook"))
        assertEquals(AudioContinuation(c.audioClipId(), 4800), disk.transcripts().last()
            .getJSONArray("utterances").getJSONObject(0).audioContinuation())
        assertFalse(ledger.listConversations().single().hasUntranscribedClips)
    }

    @Test fun liveConfirmationDoesNotAuthorizeOtherSpeechInAnUnanalyzedSuccessor() {
        quietEnds = false
        val a = first()
        elapsed += 30_000
        val b = capture(at + 30_000, FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, 20 * SAMPLE_RATE, 21 * SAMPLE_RATE)
        }, captured = elapsed)
        markMe(false)
        assertEquals(b.audioClipId(), process()?.clipId)
        val ledger = AudioLedger(disk)
        val scene = ledger.listConversations().single()
        ledger.confirmConversation(scene.id, scene.untranscribedClipIds.toSet())
        run = null
        process()
        assertEquals(listOf(a.audioClipId()), published.map { it.clipId })
        assertEquals(1, decoded.size)
        assertTrue(published.single().body.endsWith("amber notebook"))
        val after = ledger.listConversations().single()
        assertEquals(listOf(b.audioClipId()), after.untranscribedClipIds)
        assertFalse(after.userConfirmed)
        ledger.confirmConversation(after.id, after.untranscribedClipIds.toSet())
        disk.reload()
        process()
        assertEquals(listOf(a.audioClipId(), b.audioClipId()), published.map { it.clipId })
        assertTrue(published.last().body.endsWith("violet"))
    }

    @Test fun olderConfirmationDropsAmbiguousSuccessorIdsEvenAfterTheSuccessorHasBeenAnalyzed() {
        val a = first()
        val b = capture(at + 30_000, FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, SAMPLE_RATE, SAMPLE_RATE * 2)
        })
        markMe(false)
        process()
        val ledger = AudioLedger(disk)
        val saved = disk.conversations()[0]
        saved.put("userConfirmedClips", JSONArray(listOf(a.audioClipId(), b.audioClipId())))
        disk.save()
        disk.reload()

        process()
        assertEquals(listOf(a.audioClipId()), published.map { it.clipId })
        assertFalse(ledger.listConversations().single().userConfirmed)
        assertEquals(listOf(b.audioClipId()), ledger.listConversations().single().untranscribedClipIds)
    }

    @Test fun deletingARecordSilencesOnlyItsPrefixInTheSuccessorAndKeepsOtherAudioReclaimable() {
        val a = first()
        val bPcm = FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE)
        }
        val b = capture(at + 30_000, bPcm)
        process()
        val bRow = b.getJSONArray("utterances").getJSONObject(0).toString()
        disk.eraseRecord("record:${a.audioClipId()}")
        disk.reload()
        assertFalse(disk.exists(a.audioClipId()))
        assertEquals(listOf("record:${b.audioClipId()}"), disk.transcripts().map { it.getString("recordId") })
        assertArrayEquals(bPcm.apply { fill(0f, 0, 4800) }, disk.pcm(b.audioClipId()), 0f)
        val kept = disk.clips().single { it.audioClipId() == b.audioClipId() }
        assertEquals(bRow, kept.getJSONArray("utterances").getJSONObject(0).toString())
        assertFalse(awaitsTranscript(kept, AudioCleanupProtection()))
        assertTrue(publishedAudioClip(kept, disk.transcripts()) { _, _ -> true })
    }

    @Test fun anExactBatchCanRetryAfterAudioFailureAndPreservesAnotherPartOfTheSameRecording() {
        val a = first()
        val bPcm = FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE)
        }
        val b = capture(at + 30_000, bPcm)
        val c = capture(at + 60_000, FloatArray(block).apply { fill(1f, SAMPLE_RATE, 2 * SAMPLE_RATE) })
        process()
        val owners = setOf(a.audioClipId(), c.audioClipId())
        val ids = owners.mapTo(mutableSetOf()) { "record:$it" }
        val sibling = "record:${b.audioClipId()}"
        val rows = disk.transcripts()
        assertEquals(ids + sibling, rows.map { it.getString("recordId") }.toSet())
        assertEquals(1, rows.map { it.getString("conversationId") }.distinct().size)
        val failingStore = object : AudioErasureStore by disk {
            override fun erase(clipIds: Set<String>, removeConversation: (JSONObject) -> Boolean,
                removeTranscript: (JSONObject) -> Boolean, rewritten: List<JSONObject>) {
                assertEquals(owners, clipIds)
                throw IOException("Injected file cleanup failure")
            }
        }

        assertThrows(IOException::class.java) { failingStore.eraseRecords(ids) { it in owners } }
        assertEquals(ids + sibling, disk.transcripts().map { it.getString("recordId") }.toSet())
        disk.eraseRecords(ids) { it in owners }
        disk.reload()
        disk.eraseRecords(ids) { it in owners }
        process()
        assertFalse(disk.exists(a.audioClipId()))
        assertFalse(disk.exists(c.audioClipId()))
        assertEquals(listOf(sibling), disk.transcripts().map { it.getString("recordId") })
        assertArrayEquals(bPcm.apply { fill(0f, 0, 4800) }, disk.pcm(b.audioClipId()), 0f)
    }

    @Test fun deletingTheLaterRecordKeepsTheEarlierRecordsTailInItsFile() {
        val earlier = first()
        val later = capture(at + 30_000, FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE)
        })
        process()
        val earlierRecord = "record:${earlier.audioClipId()}"
        val laterRecord = "record:${later.audioClipId()}"
        assertEquals(setOf(earlierRecord, laterRecord), disk.transcripts().map { it.getString("recordId") }.toSet())

        disk.eraseRecords(setOf(laterRecord)) { it == later.audioClipId() }
        disk.reload()
        disk.eraseRecords(setOf(laterRecord)) { it == later.audioClipId() }
        process()

        assertArrayEquals(FloatArray(block).apply { fill(2f, 0, 4800) }, disk.pcm(later.audioClipId()), 0f)
        assertEquals(listOf(earlierRecord), disk.transcripts().map { it.getString("recordId") })
        val details = AudioLedger(disk).renderDetails(mapOf(earlierRecord to published.first().body),
            now = at + 60_000, hasPlayableRecord = { _, _ -> true })
        val audio = details.getValue(earlierRecord).audio.getValue(0).audio
        assertEquals(AudioContinuation(later.audioClipId(), 4800), audio.continuation)
        assertArrayEquals(FloatArray(9600) { if (it < 4800) 1f else 2f },
            disk.joinAudio(disk.pcm(audio.clipId), audio.startSample, audio.endSample, audio.continuation), 0f)
    }

    @Test fun retainedContinuationWithoutUtterancesDoesNotReopenCompletedWork() {
        val scope = "fixture scope"
        first()
        val tail = next(keepRecording = false).put("operationScope", scope).put("capturedAt", at + 60_000)
        disk.saveClip(tail)
        process()
        assertTrue(tail.getBoolean("analyzed"))
        assertEquals(0, tail.getJSONArray("utterances").length())
        disk.reload()
        val evicted = OperationJournal(null, scope, at + 61_000)
        process(log = evicted)
        assertNull(evicted.batch())
        // A crash between saving the analysis and its result must close the existing trace just once.
        val interrupted = OperationJournal(null, scope, at + 61_000)
        interrupted.audioCaptured(tail.audioClipId(), 30_000, scope, at + 60_000)
        repeat(2) { process(log = interrupted) }
        val result = interrupted.batch()!!.events.single { it.getString("phase") == "result" }
        assertEquals("skipped", result.getJSONObject("attrs").getString("status"))
        assertTrue(disk.exists(tail.audioClipId()))
        assertEquals(1, published.size)
    }

    @Test fun remoteCleanupRemovesAnAnalyzedTailOnlyBlockEvenIfItsOwnerHasAlreadyExpired() {
        val a = first()
        val b = next(keepRecording = false)
        process()
        assertTrue(b.getBoolean("analyzed"))
        assertTrue(awaitsTranscript(b, AudioCleanupProtection()))
        disk.dropPcm(a.audioClipId())
        disk.reload()

        disk.eraseRemoteRecords(setOf("wire-${a.audioClipId()}")) { "wire-$it" }
        disk.reload()
        assertFalse(disk.exists(b.audioClipId()))
        assertTrue(disk.transcripts().isEmpty())
        assertTrue(disk.clips().none { it.audioClipId() == b.audioClipId() })
    }

    @Test fun synchronizedRecordDeletionRemovesAnUnanalyzedSuccessorWithOnlyTheTailAndSilence() {
        quietEnds = false
        val a = first()
        elapsed += 30_000
        val b = next()
        assertEquals(b.audioClipId(), process()?.clipId)
        assertTrue(disk.exists(b.audioClipId()))
        assertFalse(b.getBoolean("analyzed"))

        disk.eraseRecord("record:${a.audioClipId()}") { it == a.audioClipId() }
        disk.reload()
        assertFalse(disk.exists(a.audioClipId()))
        assertFalse(disk.exists(b.audioClipId()))
        assertTrue(disk.transcripts().isEmpty())
    }

    @Test fun deletingAnUntranscribedConversationSilencesItsTailBeforeTheSuccessorIsAnalyzed() {
        markMe(false)
        val a = first()
        elapsed += 30_000
        val bPcm = FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, block - 4800)
        }
        val b = capture(at + 30_000, bPcm, captured = elapsed)
        assertEquals(b.audioClipId(), process()?.clipId)
        assertFalse(b.getBoolean("analyzed"))
        assertFalse(b.has("conversation"))
        val prefix = AudioContinuation(a.audioClipId(), 4800)
        assertEquals(prefix, b.audioContinuation("previousAudio"))
        assertTrue(decoded.isEmpty())

        assertEquals(DeleteConversationAudioResult.DELETED, disk.deleteConversationAudio(a.getString("conversation"), setOf(a.audioClipId())))
        disk.reload()
        assertFalse(disk.exists(a.audioClipId()))
        assertArrayEquals(bPcm.apply { fill(0f, 0, 4800) }, disk.pcm(b.audioClipId()), 0f)
        val kept = disk.clips().single { it.audioClipId() == b.audioClipId() }
        assertEquals(prefix, kept.audioContinuation("previousAudio"))

        val c = capture(at + 60_000, FloatArray(block).apply { fill(3f, 0, 4800) })
        assertNull(process())
        assertEquals(AudioContinuation(c.audioClipId(), 4800),
            kept.getJSONArray("utterances").getJSONObject(0).audioContinuation())
        AudioLedger(disk).confirmConversation(kept.getString("conversation"), setOf(b.audioClipId()))
        assertNull(process())
        assertArrayEquals(FloatArray(9600) { 3f }, decoded.single(), 0f)
        assertEquals(b.audioClipId(), published.single().clipId)
        assertTrue(published.single().body.endsWith("violet"))
    }

    @Test fun deletingAnUntranscribedConversationDropsAnUnanalyzedSuccessorWithOnlyItsTail() {
        quietEnds = false
        markMe(false)
        val a = first()
        elapsed += 30_000
        val b = next()
        assertEquals(b.audioClipId(), process()?.clipId)
        assertFalse(b.getBoolean("analyzed"))
        assertTrue(disk.exists(b.audioClipId()))

        assertEquals(DeleteConversationAudioResult.DELETED, disk.deleteConversationAudio(a.getString("conversation"), setOf(a.audioClipId())))
        disk.reload()
        assertFalse(disk.exists(a.audioClipId()))
        assertFalse(disk.exists(b.audioClipId()))
        markMe(true)
        process()
        assertTrue(decoded.isEmpty())
        assertTrue(disk.transcripts().isEmpty())
    }

    @Test fun deletingAPeriodRemovesATranscriptWithoutUtterances() {
        val clip = first()
        val id = clip.audioClipId()
        val transcript = JSONObject().put("recordId", "record:$id").put("clipId", id)
            .put("conversationId", "fictional-conversation").put("start", at).put("end", at + 30_000)
        disk.addTranscript(transcript)
        disk.save()

        disk.erasePeriod(at, at + 30_000)
        disk.reload()

        assertTrue(disk.transcripts().isEmpty())
        assertFalse(disk.exists(id))
        assertTrue(disk.exists(anchorId))
    }

    @Test fun periodStartingInTheTailCannotRecreateADeletedTranscript() {
        val a = first()
        val b = next()
        process()
        assertEquals("record:${a.audioClipId()}", disk.transcripts().single().getString("recordId"))
        disk.erasePeriod(at + 30_100, at + 60_001)
        disk.reload()
        AudioLedger(disk).prepare()
        process()

        assertTrue(disk.transcripts().isEmpty())
        assertFalse(disk.exists(a.audioClipId()))
        assertFalse(disk.exists(b.audioClipId()))
        assertEquals(1, decoded.size)
    }

    @Test fun deletingPublishedSpeechWipesItsTailWhenOnlyTheTailMetadataIsUnreadable() {
        val owner = first()
        val tail = capture(at + 30_000, FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE)
        })
        process()
        val id = tail.audioClipId()
        disk.dropClipMetadata(id)
        assertEquals(2f, disk.pcm(id)[0], 0f)

        disk.eraseRecord("record:${owner.audioClipId()}")

        assertFalse(disk.exists(owner.audioClipId()))
        assertArrayEquals(FloatArray(block).apply { fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE) }, disk.pcm(id), 0f)
    }

    @Test fun missingOwnerMetadataDoesNotMakeItsRetainedTailDisposable() {
        val owner = first()
        val tail = next(keepRecording = false)
        process()
        assertTrue(tail.getBoolean("analyzed"))
        disk.dropClipMetadata(owner.audioClipId())
        process()

        assertTrue(disk.exists(tail.audioClipId()))
        assertEquals(2f, disk.pcm(tail.audioClipId())[0], 0f)
        assertEquals(1, decoded.size)
    }

    @Test fun deletingAnUntranscribedPeriodWipesItsTailEvenWithUnreadableTailMetadata() {
        markMe(false)
        val owner = first()
        val tail = capture(at + 30_000, FloatArray(block).apply {
            fill(2f, 0, 4800)
            fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE)
        })
        process()
        val id = tail.audioClipId()
        assertTrue(disk.transcripts().isEmpty())
        assertEquals(AudioContinuation(id, 4800), owner.getJSONArray("utterances").getJSONObject(0).audioContinuation())
        disk.dropClipMetadata(id)

        disk.erasePeriod(at, at + 30_000)

        assertFalse(disk.exists(owner.audioClipId()))
        assertEquals(0f, disk.pcm(id)[0], 0f)
        assertArrayEquals(FloatArray(block).apply { fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE) }, disk.pcm(id), 0f)
    }

    @Test fun periodStartingInTheUnpublishedTailErasesBothHalvesAndKeepsEarlierSpeech() {
        val a = capture(at, FloatArray(block).apply {
            fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE)
            fill(1f, block - 4800)
        })
        val b = next()
        markMe(false)
        process()
        assertEquals(2, a.getJSONArray("utterances").length())
        assertTrue(published.isEmpty())

        disk.erasePeriod(at + 30_100, at + 60_001)
        disk.reload()
        assertFalse(disk.exists(b.audioClipId()))
        assertArrayEquals(FloatArray(block).apply { fill(3f, SAMPLE_RATE, 2 * SAMPLE_RATE) },
            disk.pcm(a.audioClipId()), 0f)
        markMe(true)
        process()
        assertEquals(a.audioClipId(), published.single().clipId)
        assertTrue(published.single().body.endsWith("violet"))
        assertArrayEquals(FloatArray(SAMPLE_RATE) { 3f }, decoded.single(), 0f)
    }

    @Test fun unavailableOriginalAudioStillTranscribesTheRetainedHalfAndKeepsReplayUnavailable() {
        val a = first(length = SAMPLE_RATE)
        val b = next()
        markMe(false)
        process()
        assertTrue(decoded.isEmpty())
        disk.dropPcm(b.audioClipId())
        disk.reload()
        val anchor = disk.clips().single { it.audioClipId() == anchorId }
        anchor.getJSONArray("utterances").getJSONObject(0).put("length", SAMPLE_RATE * 19)
        disk.saveClip(anchor)
        markMe(true)
        assertThrows(IOException::class.java) { process { throw IOException("fixture publication interrupted") } }
        assertArrayEquals(FloatArray(SAMPLE_RATE) { 1f }, decoded.single(), 0f)
        disk.reload()
        process()
        assertEquals(a.audioClipId(), published.single().clipId)
        assertTrue(published.single().body.endsWith("amber"))
        assertEquals(1, decoded.size)
        val record = "record:${a.audioClipId()}"
        val detail = AudioLedger(disk).renderDetails(mapOf(record to published.single().body),
            hasPlayableRecord = { _, _ -> true }).getValue(record)
        assertTrue(detail.audio.isEmpty())
    }

    @Test fun speakerSampleJoinsDelayedVadOnsetAcrossTheBoundaryOrFindsTheLongestCompleteFallback() {
        // Report onset only after collecting the lookback across both files, as sherpa can do.
        onsetSamples = 9024
        capture(at - 10_000, FloatArray(SAMPLE_RATE * 2) { 3f }, session = "fictional-earlier-run")
        val a = first()
        val b = next(length = 6400)
        process()
        val row = a.getJSONArray("utterances").getJSONObject(0)
        assertEquals(4800, row.getInt("length"))
        fun sample() = requireNotNull(pickSpeakerSample(disk.clips(), "fictional-speaker", disk::exists))
        assertEquals(a.audioClipId(), sample().clipId)
        assertArrayEquals(FloatArray(11_200) { if (it < 4800) 1f else 2f }, sample().read(disk), 0f)
        disk.dropPcm(b.audioClipId())
        assertEquals(anchorId, sample().clipId)
        assertArrayEquals(FloatArray(SAMPLE_RATE * 10) { 3f }, sample().read(disk), 0f)
        disk.clips().filter { it.audioClipId() != a.audioClipId() }.forEach { disk.dropPcm(it.audioClipId()) }
        assertArrayEquals(FloatArray(4800) { 1f }, sample().read(disk), 0f)
    }

    @Test fun earlySaveCannotSplitASentenceWhenTheCurrentSnapshotLacksItsSuccessor() {
        val a = first()
        capture(at - 60_000, FloatArray(block), session = "earlier")
        elapsed = 167_000
        val tasks = ArrayDeque<Runnable>()
        var saves = 0
        pendingWrites.enqueue({ tasks.addLast(it) }, "fictional-session", at + 30_000, 1, { process() }) {
            saves++
            next(keepRecording = false)
        }
        assertEquals(DeferredAudioAnalysis(a.audioClipId(), 198_000), process())
        assertEquals(1, saves)
        assertTrue(decoded.isEmpty())
        tasks.removeFirst().run()
        assertEquals(1, saves)
        assertArrayEquals(FloatArray(9600) { if (it < 4800) 1f else 2f }, decoded.single(), 0f)
        assertEquals(a.audioClipId(), published.single().clipId)
    }

    @Test fun successorQueuedBehindASlowDrainStillFinishesTheSentenceAfterItsWrite() {
        val a = first()
        pendingWrites.queued("fictional-session", at + 30_000, 1)
        elapsed = 167_000
        assertEquals(DeferredAudioAnalysis(a.audioClipId(), 198_000), process())
        assertFalse(a.getBoolean("analyzed"))
        assertTrue(decoded.isEmpty())
        next(keepRecording = false)
        pendingWrites.completed("fictional-session", at + 30_000, 1)
        assertNull(process())
        assertArrayEquals(FloatArray(9600) { if (it < 4800) 1f else 2f }, decoded.single(), 0f)
    }

    @Test fun aQueuedWriteHasAHardLimitAndAFailedWriteDoesNotRenewTheWait() {
        val a = first(length = SAMPLE_RATE)
        pendingWrites.queued("fictional-session", at + 30_000, 1)
        elapsed = 167_000
        assertEquals(DeferredAudioAnalysis(a.audioClipId(), 198_000), process())
        assertNull(pendingWrites.deadline(a, run, 1, 198_000))
        assertNull(pendingWrites.deadline(a, run, 2, elapsed))
        pendingWrites.completed("fictional-session", at + 30_000, 1)
        assertNull(process())
        assertArrayEquals(FloatArray(SAMPLE_RATE) { 1f }, decoded.single(), 0f)
    }

    private fun markMe(me: Boolean) {
        val speaker = disk.speakers().single().put("me", me)
        disk.saveSpeakers(listOf(speaker))
    }
}
