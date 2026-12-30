package top.jinso.tacit.audio

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import javax.crypto.spec.SecretKeySpec
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sin

/** Real encrypted PCM, synthetic speech and the same gap/spectrum checks as the phone. */
class QuietBoundaryTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 17 }, "AES") }
    private fun open(folder: File = temp.root) = jvmAudioStore(folder, key)
    private val at = 1_800_000_000_000L
    private val block = AUDIO_CLIP_SECONDS * SAMPLE_RATE
    private val word = ShortArray(6157) { i ->
        val t = i / 6157.0
        val phase = 2 * PI * (155 + 50 * t) * i / SAMPLE_RATE
        (64 * sin(PI * t) * (sin(phase) + (.2 + .9 * t) * sin(3 * phase) + .3 * sin(5 * phase))).roundToInt().toShort()
    }

    private class Speech : SpeechEngine {
        val heard = mutableListOf<FloatArray>()
        val local = mutableListOf<FloatArray>()
        val ordinary = mutableListOf<FloatArray>()
        var probe: (FloatArray, List<IntRange>) -> Unit = { _, _ -> }
        var onLocal: () -> Unit = {}
        var music = false
        var accepted = 0
        override fun segments(pcm: FloatArray): List<VoiceSegment> = error("Expected streaming analysis")
        override fun detector(): SpeechDetector {
            val regular = SampleSpeechDetector()
            return object : SpeechDetector by regular {
                // The ordinary and live-tail detectors miss quiet speech.
                override fun accept(frame: FloatArray) {
                    accepted += frame.size
                    regular.accept(FloatArray(frame.size) { if (abs(frame[it]) > .01f) frame[it] else 0f })
                }
                override fun endsQuietly(pcm: FloatArray) =
                    (pcm.size - MIN_VOICE_SAMPLES until pcm.size).none { it >= 0 && abs(pcm[it]) > .01f }
            }
        }
        override fun embedding(samples: FloatArray) = if (samples.first() > 0) floatArrayOf(1f, 0f) else null
        override fun quietReplies(samples: FloatArray, occupied: List<IntRange>): List<IntRange> {
            heard += samples
            probe(samples, occupied)
            return QuietReplies.find(samples, occupied, { listOf(it.indices) }) {
                if (music) mapOf(137 to .8f) else mapOf(0 to .9f)
            }
        }
        override fun transcribe(samples: FloatArray): String {
            ordinary += samples.copyOf()
            return "普通讲话"
        }
        override fun recognizeOnDevice(samples: FloatArray): SpeechRecognition {
            local += samples.copyOf()
            onLocal()
            return SpeechRecognition("轻声短句")
        }
    }

    private fun EncryptedAudioStore.capture(pcm: ShortArray, offset: Int = 0) =
        add(pcm, at + offset * 1000L / SAMPLE_RATE, captureRun = "run", dailySession = "session",
            firstFrame = offset.toLong(), captureElapsed = 10_000L + offset * 1000L / SAMPLE_RATE)

    private fun process(store: AudioStore, speech: Speech, wait: (JSONObject) -> Long? = { null }) =
        AudioProcessor(store, Any(), speech).drain({ true }, waitForNext = wait) { "published-${it.clipId}" }

    private fun EncryptedAudioStore.pair(before: Int = 640, right: Int = block, ordinary: Boolean = false): Pair<String, String> {
        val pcm = ShortArray(block + right)
        if (ordinary) {
            pcm.fill(1200, SAMPLE_RATE, 11 * SAMPLE_RATE)
            pcm.fill(2400, block + 5 * SAMPLE_RATE, block + 15 * SAMPLE_RATE)
        }
        word.copyInto(pcm, block - before)
        return capture(pcm.copyOfRange(0, block)) to capture(pcm.copyOfRange(block, pcm.size), block)
    }

    private fun assertWhole(disk: AudioStore, before: Int): JSONObject {
        val reply = disk.clips().single { it.isQuietReply() }
        assertTrue(reply.wholeQuietReply())
        val from = reply.getInt("cutFirst")
        val start = block - before
        assertEquals(at + from * 1000L / SAMPLE_RATE, reply.getLong("start"))
        val pcm = disk.pcm(reply.audioClipId())
        assertTrue("Word [$start, ${start + word.size}) missing samples in [$from, ${from + pcm.size})",
            from <= start && from + pcm.size >= start + word.size)
        assertArrayEquals(FloatArray(word.size) { word[it] / 32768f },
            pcm.copyOfRange(start - from, start - from + word.size), 0f)
        return reply
    }

    @Test fun fortyMillisecondsOrLessOnEitherSideSurviveAsOneRecording() {
        for (before in listOf(640, word.size - 640, word.size / 2, 64, word.size - 64)) {
            val folder = temp.newFolder()
            val disk = open(folder)
            val speech = Speech()
            disk.pair(before)
            process(disk, speech)
            val cold = open(folder)
            assertWhole(cold, before)
            assertEquals(1, cold.clips().size)
            assertTrue(cold.speakers().isEmpty() && speech.ordinary.isEmpty() && speech.local.isEmpty())
            assertTrue(speech.heard.all { pcm -> pcm.all { it == 0f } })
        }
    }

    @Test fun anUnvoicedSibilantAtTheCutKeepsItsVowelAndUsesOnlyTheExistingWait() {
        // A fricative can have near-zero or negative lag-one correlation even when
        // the following vowel has strong spectral evidence and the VAD accepts it.
        val reply = word.copyOf()
        var seed = 7
        for (i in 0 until 1400) {
            seed = seed * 1664525 + 1013904223
            reply[i] = ((seed ushr 28) - 8).toShort()
        }
        val before = 640
        val disk = open()
        val speech = Speech()
        val left = disk.capture(ShortArray(block).also { reply.copyInto(it, block - before, 0, before) })
        val pending = process(disk, speech) { audioTailDeadline(it, "run", 11_000) }
        assertEquals(DeferredAudioAnalysis(left, 41_000), pending)
        disk.capture(ShortArray(block).also { reply.copyInto(it, 0, before) }, block)
        process(open(), speech)
        val cold = open()
        val single = cold.clips().single { it.isQuietReply() }
        val begin = block - before - single.getInt("cutFirst")
        assertTrue(begin >= 0)
        assertArrayEquals(FloatArray(reply.size) { reply[it] / 32768f },
            cold.pcm(single.audioClipId()).copyOfRange(begin, begin + reply.size), 0f)
        assertFalse(AudioLedger(cold).isClipConfirmed(single))
        assertTrue(speech.ordinary.isEmpty() && speech.local.isEmpty())
    }

    @Test fun boundaryLookaheadDoesNotDeferClicksOrSteadyUnvoicedNoise() {
        val click = FloatArray(block).apply { this[lastIndex] = .002f }
        assertFalse(click.mayEndMidReply())
        val noise = FloatArray(block) { if (it % 2 == 0) .001f else -.001f }
        assertFalse(noise.mayEndMidReply())
    }

    @Test fun aWeakLiveOnsetWaitsOnlyUntilTheExistingCaptureDeadline() {
        val disk = open()
        val speech = Speech()
        val left = disk.capture(ShortArray(block).also { word.copyInto(it, block - 640, 0, 640) })
        val waiting = process(disk, speech) { audioTailDeadline(it, "run", 11_000) }
        assertEquals(DeferredAudioAnalysis(left, 41_000), waiting)
        assertFalse(disk.clip(left)!!.getBoolean("analyzed"))
        disk.capture(ShortArray(block).also { word.copyInto(it, 0, 640) }, block)
        assertNull(process(open(), speech) { audioTailDeadline(it, "run", 40_000) })
        assertWhole(open(), 640)
    }

    @Test fun aShortStopFileCanSupplyEitherMissingEndEvenBeforeTheStreamLookback() {
        for (before in listOf(640, word.size - 640)) {
            val folder = temp.newFolder()
            val disk = open(folder)
            disk.pair(before, right = word.size - before)
            process(disk, Speech())
            assertWhole(open(folder), before)
        }
    }

    @Test fun aMissingSuccessorUsesOnlyTheExistingWaitAndSilentOrSteadyTailsNeverWait() {
        val disk = open()
        val speech = Speech()
        val left = disk.capture(ShortArray(block).also { word.copyInto(it, block - 640, 0, 640) })
        val pending = PendingAudioWrites()
        pending.queued("run", at + 30_000, 1)
        fun run(now: Long) = process(disk, speech) { pending.deadline(it, "run", 1, now) }
        assertEquals(DeferredAudioAnalysis(left, 41_000), run(21_000))
        assertEquals(DeferredAudioAnalysis(left, 73_000), run(42_000))
        assertEquals(DeferredAudioAnalysis(left, 73_000), run(72_999))
        assertNull(run(73_000))
        assertFalse(disk.exists(left))
        for (level in listOf<Short>(0, 14)) {
            disk.capture(ShortArray(block) { level })
            assertNull(run(21_000))
        }
        assertTrue(disk.clips().isEmpty())
    }

    @Test fun neitherLiveBuffersNorAutomaticSpeechCanReclaimTheReplyAndACancelledSelectionStaysLocal() {
        val disk = open()
        val (left, right) = disk.pair(ordinary = true)
        val speech = Speech()
        var sawScrubbedPrefix = false
        speech.probe = { pcm, occupied ->
            if (pcm.size > block) {
                assertTrue(speech.accepted >= pcm.size + SAMPLE_RATE)
                assertEquals(listOf(SAMPLE_RATE until 11 * SAMPLE_RATE), occupied)
            } else {
                val prefix = occupied.first()
                assertEquals(0, prefix.first)
                assertTrue(prefix.count() >= word.size - 640)
                assertTrue(prefix.all { pcm[it] == 0f })
                sawScrubbedPrefix = true
            }
        }
        process(disk, speech)
        assertTrue(sawScrubbedPrefix)
        val reply = assertWhole(disk, 640)
        val id = reply.audioClipId()
        val room = reply.getString("conversation")
        val ledger = AudioLedger(disk)
        assertEquals(20.0, disk.speakers().single().getDouble("seconds"), 0.0)
        ledger.markMe(disk.speakers().single().getString("id"))
        process(disk, speech)
        assertEquals(setOf(left, right), disk.transcripts().mapTo(mutableSetOf()) { it.getString("clipId") })
        assertFalse(ledger.isClipConfirmed(reply))
        assertTrue(speech.local.isEmpty())
        assertEquals(2, speech.ordinary.size)
        for ((i, level) in listOf(1200, 2400).withIndex()) {
            assertArrayEquals(FloatArray(10 * SAMPLE_RATE) { level / 32768f }, speech.ordinary[i], 0f)
        }
        val start = reply.getInt("cutFirst")
        val end = start + reply.getInt("samples")
        assertTrue((start until block).allInSilence(disk.pcm(left)))
        assertTrue((0 until end - block).allInSilence(disk.pcm(right)))
        assertArrayEquals(disk.pcm(id), ledger.conversationSample(room, disk.clips(), setOf(id))!!.read(disk), 0f)
        assertThrows(IllegalArgumentException::class.java) { ledger.confirmConversation(room, setOf(id, right)) }
        ledger.confirmConversation(room, setOf(id))
        speech.onLocal = { disk.conversation(room)!!.remove("userConfirmedClips"); disk.save() }
        process(disk, speech)
        assertEquals(1, speech.local.size)
        val cold = open()
        assertFalse(AudioLedger(cold).isClipConfirmed(cold.clip(id)!!))
        assertNull(cold.transcript("published-$id"))
        process(cold, speech)
        assertEquals(1, speech.local.size)
        assertEquals(DeleteConversationAudioResult.DELETED, cold.deleteConversationAudio(room, setOf(id)))
        val removed = open()
        process(removed, Speech())
        assertEquals(setOf(left, right), removed.clips().mapTo(mutableSetOf()) { it.audioClipId() })
        assertTrue((0 until end - block).allInSilence(removed.pcm(right)))
    }

    private fun IntRange.allInSilence(pcm: FloatArray) = !isEmpty() && all { pcm[it] == 0f }

    @Test fun aWaitingSuccessorCannotRestoreAStaleBackupAndExpiryDoesNotReleaseItsPrefix() {
        val disk = open()
        val (left, right) = disk.pair(ordinary = true)
        val original = temp.root.resolve("$right.pcm.enc")
        val stale = original.readBytes()
        val speech = Speech()
        // Simulate an unfinished later sentence on the right, after the quiet reply has settled.
        val engine = object : SpeechEngine by speech {
            override fun detector() = object : SpeechDetector by speech.detector() {
                override fun endsQuietly(pcm: FloatArray) = false
            }
        }
        val waiting = AudioProcessor(disk, Any(), engine).drain({ true }, waitForNext = { 80_000L }) { error("Not confirmed") }
        assertEquals(DeferredAudioAnalysis(right, 80_000), waiting)
        assertTrue(speech.heard.single().all { it == 0f })
        assertTrue(disk.clip(left)!!.getBoolean("analyzed"))
        assertFalse(disk.clip(right)!!.getBoolean("analyzed"))
        val reply = assertWhole(disk, 640)
        val moved = reply.getInt("cutFirst") + reply.getInt("samples") - block
        assertTrue((0 until moved).allInSilence(disk.pcm(right)))
        val committed = original.readBytes()
        val backup = temp.root.resolve("$right.pcm.enc.bak")
        backup.writeBytes(stale)
        val cold = open()
        assertFalse(cold.exists(right))
        assertThrows(IllegalStateException::class.java) { cold.backupPcm(right, block) }
        assertArrayEquals(committed, original.readBytes())
        assertTrue(backup.delete())
        val expiry = reply.getLong("start") + 86_400_000L
        cold.prune(1, expiry)
        assertTrue(cold.exists(reply.audioClipId()))
        cold.prune(1, expiry + 1)
        assertFalse(cold.exists(reply.audioClipId()))
        val after = open()
        process(after, Speech())
        assertEquals(right, after.clips().single().audioClipId())
        assertTrue((0 until moved).allInSilence(after.pcm(right)))
        assertArrayEquals(committed, original.readBytes())
    }

    @Test fun aWaitingBlocksOwnMusicProtectsItsHeadBeforeItsVoiceCanBeAnalysed() {
        for (start in listOf(0, SAMPLE_RATE)) {
            val folder = temp.newFolder()
            val disk = open(folder)
            val speech = Speech()
            disk.capture(ShortArray(block).also { word.copyInto(it, block - 640, 0, 640) })
            val right = disk.capture(ShortArray(block).apply {
                word.copyInto(this, 0, 640)
                fill(-1200, start, start + SAMPLE_RATE)
                fill(1500, block - SAMPLE_RATE)
            }, block)
            val waiting = process(disk, speech) { 90_000L }
            assertEquals(right, waiting?.clipId)
            assertFalse(disk.clip(right)!!.getBoolean("analyzed"))
            assertEquals(block + start, speech.heard.single().size)
            assertEquals(start != 0, disk.clips().any { it.isQuietReply() })
            process(open(folder), speech)
            val cold = open(folder)
            assertEquals(start != 0, cold.clips().any { it.isQuietReply() })
            if (start != 0) assertWhole(cold, 640)
            val pcm = cold.pcm(right)
            assertTrue((start until start + SAMPLE_RATE).all { pcm[it] == -1200 / 32768f })
            assertEquals(1.0, cold.speakers().single().getDouble("seconds"), 0.0)
        }
    }

    @Test fun aJoinedReplyCannotBeHandedOffToAFileThatDoesNotContainTheBeginning() {
        for (leftSize in listOf(640, word.size / 2)) {
            val folder = temp.newFolder()
            val disk = open(folder)
            val speech = Speech()
            val start = word.size - leftSize
            disk.capture(ShortArray(block).also { word.copyInto(it, block - leftSize, 0, leftSize) })
            val right = disk.capture(ShortArray(block).apply {
                word.copyInto(this, 0, leftSize)
                fill(1500, start, start + SAMPLE_RATE)
            }, block)
            process(disk, speech)
            val cold = open(folder)
            val reply = assertWhole(cold, leftSize)
            assertFalse(AudioLedger(cold).isClipConfirmed(reply))
            val row = cold.clip(right)!!.getJSONArray("utterances").objects().single()
            assertEquals(start, row.getInt("start"))
            assertEquals(0, row.quietLead())
            assertEquals(SAMPLE_RATE, row.detectedLength())
            assertEquals(1.0, cold.speakers().single().getDouble("seconds"), 0.0)
            assertTrue(cold.pcm(right).take(start).all { it == 0f })
            assertTrue(speech.ordinary.isEmpty() && speech.local.isEmpty())
        }
    }

    @Test fun anUnbrokenOnsetWhollyInTheSecondFileStillBelongsToThatSpeech() {
        val disk = open()
        val speech = Speech()
        val start = word.size
        disk.capture(ShortArray(block))
        val right = disk.capture(ShortArray(block).apply {
            word.copyInto(this)
            fill(1500, start, start + SAMPLE_RATE)
        }, block)
        process(disk, speech)
        val row = disk.clip(right)!!.getJSONArray("utterances").objects().single()
        assertEquals(SAMPLE_RATE, row.detectedLength())
        assertEquals(start, row.getInt("start") + row.quietLead())
        assertEquals(start, row.quietLead())
        assertTrue(disk.clips().none { it.isQuietReply() })
    }

    @Test fun theMusicVetoAppliesToTheJoinedWordAndEitherBlocksEligibilityCanForbidTheJoin() {
        val veto = open()
        veto.pair(ordinary = true)
        val music = Speech().apply { this.music = true }
        process(veto, music)
        assertTrue(music.heard.any { it.size > block })
        assertFalse(veto.clips().any { it.isQuietReply() })
        assertEquals(20.0, veto.speakers().single().getDouble("seconds"), 0.0)
        val changes = listOf(
            "dailySession" to "other", "captureRun" to "another", "cutFirst" to block + 1,
            "start" to at + 30_001, "segmentSplit" to true, "textPrepared" to true,
            REVIEW_QUIET to false, CAPTURE_DURING_ERASURE to "other", "meeting" to "meeting",
        )
        for ((key, value) in changes) {
            val disk = open(temp.newFolder())
            val (_, right) = disk.pair()
            disk.saveClip(disk.clip(right)!!.put(key, value))
            val speech = Speech()
            process(disk, speech)
            assertFalse(key, speech.heard.any { it.size > block })
            assertFalse(key, disk.clips().any {
                it.isQuietReply() && it.getLong("start") < at + 30_000 && it.audioEnd() > at + 30_000
            })
        }
    }

    @Test fun losingEitherSourceOrPermissionDuringTheJointReviewNeverCommitsItsCandidate() {
        for (lost in listOf("left", "right", "permission")) {
            val folder = temp.newFolder()
            val disk = open(folder)
            val (left, right) = disk.pair()
            var allowed = true
            var visited = false
            val speech = Speech().apply {
                probe = { pcm, _ ->
                    check(pcm.size > block)
                    visited = true
                    when (lost) {
                        "left" -> disk.discard(left)
                        "right" -> disk.discard(right)
                        else -> allowed = false
                    }
                }
            }
            AudioProcessor(disk, Any(), speech).drain({ allowed }) { error("No publication") }
            assertTrue(visited)
            val cold = open(folder)
            assertEquals(lost != "left", cold.exists(left))
            assertEquals(lost != "right", cold.exists(right))
            assertTrue(cold.clips().none { it.isQuietReply() || it.getBoolean("analyzed") })
            assertTrue(speech.heard.all { pcm -> pcm.all { it == 0f } })
            if (lost == "permission") {
                process(cold, Speech())
                assertWhole(cold, 640)
            }
        }
    }

    @Test fun aFailedJointReviewLeavesBothOriginalsForTheOrdinaryRetry() {
        val disk = open()
        val (left, right) = disk.pair()
        val raw = listOf(left, right).map { disk.backupPcm(it, block) }
        val speech = Speech().apply { probe = { pcm, _ -> if (pcm.size > block) error("model failed") } }
        process(disk, speech)
        val cold = open()
        assertEquals(1, cold.clip(left)!!.getInt(AUDIO_FAILURES))
        assertFalse(cold.clip(right)!!.has(AUDIO_FAILURES))
        assertArrayEquals(raw[0], cold.backupPcm(left, block))
        assertArrayEquals(raw[1], cold.backupPcm(right, block))
        assertTrue(cold.clips().none { it.isQuietReply() || it.getBoolean("analyzed") })
        process(cold, Speech())
        assertWhole(cold, 640)
    }

    @Test fun aFreshErasureScopeCanOwnTwoConsecutiveCutsWithoutReusingTheMiddlePrefix() {
        val disk = open()
        val deletion = PendingActivityAudio(listOf(AudioRecordDeletion("previous", null)))
        val pcm = ShortArray(3 * block)
        word.copyInto(pcm, block - 640)
        word.copyInto(pcm, 2 * block - 640)
        for (i in 0..2) {
            val id = disk.capture(pcm.copyOfRange(i * block, (i + 1) * block), i * block)
            disk.saveClip(disk.clip(id)!!.put(CAPTURE_DURING_ERASURE, deletion.stamp))
        }
        fun available(store: AudioStore) = deletion.available(store, emptyMap()) { "source-$it" }
        process(available(disk), Speech())
        val cold = available(open())
        assertEquals(2, cold.clips().size)
        for ((i, clip) in cold.clips().withIndex()) {
            assertTrue(clip.wholeQuietReply())
            val from = clip.getInt("cutFirst")
            val offset = (i + 1) * block - 640 - from
            assertArrayEquals(FloatArray(word.size) { word[it] / 32768f },
                cold.pcm(clip.audioClipId()).copyOfRange(offset, offset + word.size), 0f)
        }
        assertEquals(2, cold.conversations().size)
        assertTrue(cold.transcripts().isEmpty())
    }

    @Test fun aColdStartCanJoinTheLastShortJournalToAnEarlierFullBlockExactlyOnce() {
        val disk = open()
        val before = word.size - 640
        val left = DailyBlock(at, "run", 0, "session", null)
        val right = DailyBlock(at + 30_000, "run", block.toLong(), "session", null)
        disk.dailyJournal.append(left, 0, ShortArray(block).also { word.copyInto(it, block - before, 0, before) })
        disk.dailyJournal.append(right, 0, word.copyOfRange(before, word.size))
        val recovered = open()
        assertTrue(recovered.recoverDailyAudio(0, at + 31_000) { AudioStage.QUEUE })
        process(recovered, Speech())
        val id = assertWhole(recovered, before).audioClipId()
        val cold = open()
        assertTrue(cold.recoverDailyAudio(0, at + 32_000) { AudioStage.QUEUE })
        process(cold, Speech())
        assertEquals(id, cold.clips().single().audioClipId())
        assertFalse(cold.hasStoredPcm(left.id))
        assertFalse(cold.hasStoredPcm(right.id))
    }

    @Test fun aLatePredecessorCannotBorrowFromAPublishedSuccessor() {
        val disk = open()
        val right = disk.capture(ShortArray(block).also { word.copyInto(it, 0, 640) }, block)
        val prior = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
            override fun transcribe(samples: FloatArray) = "先前的讲话"
        }
        AudioProcessor(disk, Any(), prior).drain({ true }) { error("Not confirmed") }
        val room = disk.clip(right)!!.getString("conversation")
        AudioLedger(disk).confirmConversation(room, setOf(right))
        AudioProcessor(disk, Any(), prior).drain({ true }) { "prior" }
        val transcript = disk.transcript("prior")!!.toString()
        val file = temp.root.resolve("$right.pcm.enc")
        val sealed = file.readBytes()
        disk.capture(ShortArray(block).also { word.copyInto(it, block - 640, 0, 640) })
        val speech = Speech()
        process(open(), speech)
        val cold = open()
        assertEquals(block, speech.heard.single().size)
        assertEquals(right, cold.clips().single().audioClipId())
        assertEquals(transcript, cold.transcript("prior")!!.toString())
        assertArrayEquals(sealed, file.readBytes())
    }

    private enum class Stop { STAGING, BEFORE_INDEX, AFTER_INDEX, AFTER_PREFIX_RENAME, AFTER_FILES }

    private fun interrupt(folder: File, right: String, stop: Stop): EncryptedAudioStore {
        val db = JsonFileAudioIndex(folder.resolve(AUDIO_INDEX_DB))
        val index = object : AudioIndexDb by db {
            override fun write(change: AudioIndexChange) {
                val transfer = change.state[QuietClipFiles.RECEIPT] != null
                if (transfer && stop == Stop.BEFORE_INDEX) throw IOException("before index")
                if (!transfer && QuietClipFiles.RECEIPT in change.state && stop == Stop.AFTER_FILES) {
                    throw IOException("after file replacements")
                }
                db.write(change)
                if (!transfer) return
                if (stop == Stop.AFTER_INDEX) throw IOException("after index")
                if (stop == Stop.AFTER_PREFIX_RENAME) {
                    val replacement = folder.resolve(".quiet-transfer/$right.pcm.enc")
                    check(replacement.renameTo(folder.resolve(replacement.name)))
                    throw IOException("after replacing the successor")
                }
            }
        }
        return EncryptedAudioStore(folder, key, openIndex = { _, _, _ -> index }, syncDirectory = {
            if (it.name == ".quiet-transfer" && stop == Stop.STAGING) throw IOException("during staging")
        })
    }

    @Test fun eachInterruptionRestoresBothSourcesOrOneWholeReplyWithNoSecondOwner() {
        for (ordinary in listOf(false, true)) for (stop in Stop.entries) {
            val folder = temp.newFolder()
            val disk = open(folder)
            val (left, right) = disk.pair(ordinary = ordinary)
            val originals = listOf(left, right).associateWith { folder.resolve("$it.pcm.enc").readBytes() }
            val rightFile = folder.resolve("$right.pcm.enc")
            assertTrue(rightFile.setLastModified(at + 30_000))
            assertThrows(IOException::class.java) { process(interrupt(folder, right, stop), Speech()) }
            val cold = open(folder)
            if (stop == Stop.STAGING || stop == Stop.BEFORE_INDEX) {
                assertEquals(2, cold.clips().size)
                for ((id, bytes) in originals) {
                    assertFalse(cold.clip(id)!!.getBoolean("analyzed"))
                    assertArrayEquals(bytes, folder.resolve("$id.pcm.enc").readBytes())
                }
            } else {
                val reply = assertWhole(cold, 640)
                assertFalse(cold.clip(right)!!.getBoolean("analyzed"))
                assertTrue((0 until word.size - 640).allInSilence(cold.pcm(right)))
                assertEquals(ordinary, cold.hasStoredPcm(left))
                if (ordinary) assertTrue((reply.getInt("cutFirst") until block).allInSilence(cold.pcm(left)))
                assertEquals(at + 30_000, rightFile.lastModified())
            }
            process(cold, Speech())
            val final = open(folder)
            assertWhole(final, 640)
            assertEquals(if (ordinary) 3 else 1, final.clips().size)
            assertEquals(ordinary, final.hasStoredPcm(left))
            assertEquals(ordinary, final.hasStoredPcm(right))
            if (ordinary) {
                assertEquals(2, final.speakers().single().getInt("segments"))
                assertTrue((0 until word.size - 640).allInSilence(final.pcm(right)))
                assertEquals(at + 30_000, rightFile.lastModified())
            }
            assertEquals(0, final.unindexedAudioCount())
            assertFalse(folder.resolve(".quiet-transfer").exists())
            assertNull(JsonFileAudioIndex(folder.resolve(AUDIO_INDEX_DB)).state(QuietClipFiles.RECEIPT))
        }
    }

    @Test fun deletingTheSelectedQuietLineNeverRestoresTheFormerPrefixOrRewritesOrdinaryFiles() {
        val disk = open()
        val (left, right) = disk.pair(ordinary = true)
        val speech = Speech()
        process(disk, speech)
        val reply = assertWhole(disk, 640)
        val room = reply.getString("conversation")
        val id = reply.audioClipId()
        val ledger = AudioLedger(disk)
        val ordinary = listOf(left, right).associateWith { temp.root.resolve("$it.pcm.enc").readBytes() }
        ledger.confirmConversation(room, setOf(id))
        val root = "01JF" + "0".repeat(20) + "R1"
        AudioProcessor(disk, Any(), speech).drain({ true }) {
            assertEquals(id, it.clipId)
            root
        }
        assertEquals(1, speech.local.size)
        assertTrue(speech.ordinary.isEmpty())
        val file = SegmentDeleteBlock(id, 0, reply.getInt("samples"), temp.root.resolve("$id.pcm.enc").cutDigest())
        val plan = SegmentDeletePlan("hub", "cut", segmentOrigin(room), "v1", 0, 1,
            0L until file.end, listOf(file), listOf(SegmentRoot(root, id, emptyList())))
        val index = SegmentIndexRows(disk.indexDbOrNull()!!)
        val entry = index.entry(plan)
        assertTrue(disk.silenceSamples(id, file.ranges(listOf(plan.cut))))
        disk.segmentExclusive {
            disk.segmentFence(listOf(id), true)
            index.apply(plan, entry)
            disk.segmentFence(emptyList(), false)
        }
        process(open(), Speech())
        val cold = open()
        assertNull(cold.transcript(root))
        assertFalse(cold.hasStoredPcm(id))
        assertNull(cold.conversation(room))
        for ((source, original) in ordinary) assertArrayEquals(original, temp.root.resolve("$source.pcm.enc").readBytes())
        assertTrue((0 until word.size - 640).allInSilence(cold.pcm(right)))
    }
}
