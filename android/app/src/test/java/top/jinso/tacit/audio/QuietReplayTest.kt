package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.spec.SecretKeySpec

/** Synthetic microphone samples, real encrypted files. Only the model and the SQLCipher driver are fakes. */
class QuietReplayTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 7 }, "AES") }
    private fun open() = jvmAudioStore(temp.root, key)
    private val at = 1_800_000_000_000L
    private val second = SAMPLE_RATE
    private val first = 1_600 until 4_800
    private val last = 32_000 until 36_000
    private val speech = FakeSpeech()
    private val published = mutableListOf<AudioPublication>()

    private class FakeSpeech : SpeechEngine {
        val probed = mutableListOf<Pair<FloatArray, List<IntRange>>>()
        val local = mutableListOf<FloatArray>()
        val ordinary = mutableListOf<FloatArray>()
        var streaming = true
        var find: (FloatArray) -> List<IntRange> = { emptyList() }
        var decode: () -> String = { "收到" }
        var regular: (FloatArray) -> List<VoiceSegment> = { emptyList() }
        override fun detector() = if (streaming) SampleSpeechDetector() else null
        override fun segments(pcm: FloatArray) = regular(pcm)
        override fun embedding(samples: FloatArray) = if (samples[0] < 0) null else floatArrayOf(1f, 0f)
        override fun quietReplies(samples: FloatArray, occupied: List<IntRange>): List<IntRange> {
            probed += samples to occupied.toList()
            return find(samples)
        }
        override fun transcribe(samples: FloatArray): String {
            ordinary += samples.copyOf()
            return "普通讲话"
        }
        override fun recognizeOnDevice(samples: FloatArray): SpeechRecognition {
            local += samples.copyOf()
            return SpeechRecognition(decode(), "zh")
        }
    }

    private fun EncryptedAudioStore.capture(samples: ShortArray, time: Long = at) =
        add(samples, time, captureRun = "run", dailySession = "session")

    private fun ShortArray.tone(range: IntRange, value: Short = 20) =
        apply { fill(value, range.first, range.last + 1) }

    private fun drain(disk: AudioStore = open(), speechEngine: SpeechEngine = speech,
        publish: (AudioPublication) -> String? = { published += it; "record-${it.clipId}" }) =
        AudioProcessor(disk, Any(), speechEngine).drain({ true }, publish = publish)

    private fun AudioLedger.waiting() = listConversations().filter { it.untranscribedInfo?.hasQuietReplies == true }
        .sortedBy { it.start }
    private fun AudioLedger.confirm(row: AudioConversation) = confirmConversation(row.id, row.untranscribedClipIds.toSet())

    @Test fun clippedOnsetIsHeardWithTheSentenceButDoesNotIncreasePresenceOrLeaveThePhone() {
        val disk = open()
        val onset = 8_000
        val main = 13_600
        val end = main + 19 * second + 12_800
        val id = disk.capture(ShortArray(end).tone(onset until main, 7).tone(main until end, 100))
        speech.streaming = false
        speech.regular = { listOf(VoiceSegment(main, it.copyOfRange(main, end), floatArrayOf(1f, 0f))) }
        speech.find = { listOf(onset until main) }
        drain(disk)
        val ledger = AudioLedger(disk)
        val voice = disk.speakers().single()
        assertEquals(19.8, voice.getDouble("seconds"), .00001)
        ledger.markMe(voice.getString("id"))
        drain(disk)
        val row = ledger.listConversations().single()
        assertEquals(19_800L, row.untranscribedInfo!!.mySpeechMillis)
        assertTrue(published.isEmpty())
        assertTrue(speech.ordinary.isEmpty())
        assertTrue(speech.local.all { samples -> samples.all { it == 100 / 32768f } })
        val playback = ledger.conversationSample(row.id, disk.clips(), setOf(id))!!.read(disk)
        assertEquals(7 / 32768f, playback.first(), 0f)
        assertEquals(100 / 32768f, playback[main - onset], 0f)
        assertEquals(main, pickSpeakerSample(disk.clips(), voice.getString("id"), disk::exists)!!.from)
        ledger.confirm(row)
        speech.local.clear()
        drain(open())
        assertEquals(id, published.single().clipId)
        assertTrue(speech.ordinary.isEmpty())
        val local = speech.local.single()
        assertEquals(end - onset, local.size)
        assertEquals(7 / 32768f, local[0], 0f)
        assertEquals(100 / 32768f, local[main - onset], 0f)
    }

    @Test fun automaticTranscriptionNeverUsesTheAdditionalOnsetEvenAfterTheThreshold() {
        val disk = open()
        val main = second
        val end = main + 21 * second
        val intro = 10_000 until main
        disk.capture(ShortArray(end).tone(intro, 10).tone(main until end, 110))
        speech.streaming = false
        speech.regular = { listOf(VoiceSegment(main, it.copyOfRange(main, end), floatArrayOf(1f, 0f))) }
        speech.find = { listOf(intro) }
        drain(disk)
        AudioLedger(disk).markMe(disk.speakers().single().getString("id"))
        drain(disk)
        assertEquals(1, published.size)
        assertTrue(speech.ordinary.single().all { it == 110 / 32768f })
        assertEquals(21 * second, speech.ordinary.single().size)
        assertTrue(AudioLedger(disk).waiting().isEmpty())
    }

    @Test fun aPauseAtTheBoundaryKeepsTheReplyIndependent() {
        val disk = open()
        val normal = second until 2 * second
        disk.capture(ShortArray(2 * second).tone(first).tone(normal, 23))
        speech.streaming = false
        speech.regular = { listOf(VoiceSegment(second, it.copyOfRange(second, 2 * second), floatArrayOf(1f, 0f))) }
        speech.find = { listOf(first.first until second) }
        drain(disk)
        assertEquals(1, AudioLedger(disk).waiting().size)
        assertEquals(2, AudioLedger(disk).listConversations().size)
    }

    @Test fun silentLeadInIsShortenedForLocalDecodingOnly() {
        val disk = open()
        val all = 0 until 2 * second
        val word = 15_999 until 18_321
        val original = ShortArray(2 * second).tone(word, 2)
        val reference = FloatArray(original.size) { original[it] / 32768f }
        disk.capture(original)
        speech.streaming = false
        speech.find = { listOf(all) }
        drain(disk)
        val ledger = AudioLedger(disk)
        val row = ledger.waiting().single()
        ledger.confirm(row)
        drain(disk)
        val local = speech.local.single()
        assertEquals(word.count() + 2 * 5120, local.size)
        assertEquals(word.count(), local.count { it != 0f })
        assertArrayEquals(reference, disk.pcm(row.clipIds.single()), 0f)
    }

    @Test fun noRegularVoiceKeepsOnlyTheTwoChosenIntervalsAndConsentNeverExtendsToTheOtherOne() {
        val source = open().capture(ShortArray(3 * second).tone(first).tone(last, 35))
        speech.find = { listOf(last, first, last, 0..-1, -1..10, it.size..it.size) }
        drain()
        val disk = open()
        val ledger = AudioLedger(disk)
        val rows = ledger.waiting()
        assertEquals(listOf(at + 100, at + 2_000), rows.map { it.start })
        assertEquals(listOf(at + 300, at + 2_250), rows.map { it.end })
        assertEquals(2, rows.map { it.id }.distinct().size)
        assertFalse(disk.hasStoredPcm(source))
        assertEquals(2, disk.clips().size)
        assertTrue(disk.speakers().isEmpty())
        assertTrue(speech.probed.single().first.all { it == 0f })
        assertTrue(rows.all { it.untranscribedAudioAvailable && !it.userConfirmed && !it.transcribePending &&
            it.untranscribedInfo!!.mySpeechMillis == 0L && it.untranscribedInfo.ownWords.isEmpty() })
        assertTrue(ledger.pendingTranscriptionStatuses().isEmpty())
        assertTrue(ledger.pendingRelistenScenes { error("No published text") }.isEmpty())
        assertNull(pickSpeakerSample(disk.clips(), "", disk::exists))
        val firstId = rows.first().untranscribedClipIds.single()
        val other = rows.last().untranscribedClipIds.single()
        assertNull(ledger.conversationSample(rows.first().id, disk.clips(), setOf(other)))
        val preview = ledger.conversationSample(rows.first().id, disk.clips(), setOf(firstId))!!
        assertEquals(firstId, preview.clipId)
        assertArrayEquals(FloatArray(first.count()) { 20 / 32768f }, preview.read(disk), 0f)
        assertThrows(IllegalArgumentException::class.java) {
            ledger.confirmConversation(rows.first().id, setOf(firstId, other))
        }
        assertThrows(AudioRetryRejected::class.java) { ledger.retryConfirmedClips(rows.first().id, true) }
        drain()
        assertTrue(speech.local.isEmpty() && speech.ordinary.isEmpty() && published.isEmpty())
        ledger.confirm(rows.first())
        val cloud = CloudSpeechEngine(speech, { error("No cloud settings or network for a quiet reply") },
            CloudTranscriptionClient(), { error("No cloud request") })
        drain(speechEngine = cloud)
        drain(speechEngine = cloud)
        assertTrue(speech.ordinary.isEmpty())
        assertArrayEquals(FloatArray(first.count()) { 20 / 32768f }, speech.local.single(), 0f)
        val saved = published.single()
        assertEquals(firstId, saved.clipId)
        assertTrue(saved.body.endsWith(" 说话人未确认：收到"))
        assertEquals(rows.first().start, saved.start)
        assertEquals(rows.first().end, saved.end)
        val reopened = AudioLedger(open())
        assertEquals(other, reopened.waiting().single().untranscribedClipIds.single())
        assertTrue(reopened.pendingRelistenScenes { error("No second pass for quiet replies") }.isEmpty())
        val detail = reopened.renderDetails(mapOf("record-$firstId" to saved.body), hasPlayableRecord = { _, _ -> true })
            .values.single()
        assertEquals("说话人未确认：收到", detail.body)
        assertTrue(detail.participants.isEmpty())
        assertTrue(detail.audio.values.single().quiet)
        assertEquals(firstId, detail.audio.values.single().audio.clipId)
    }

    @Test fun approvedRegularSpeechKeepsItsOwnSamplesAndNeverClaimsOrBacksUpASecondCopyOfAReply() {
        val disk = open()
        val regular = second until 21 * second
        val raw = ShortArray(22 * second).tone(first).tone(regular, 500)
        val source = disk.capture(raw)
        speech.find = { listOf(first, regular, first.first..regular.first, (regular.first - 10)..regular.first) }
        drain(disk)
        assertEquals(listOf(regular), speech.probed.single().second)
        val ledger = AudioLedger(disk)
        val reply = ledger.waiting().single()
        val regularRow = ledger.listConversations().single { it.id != reply.id }
        assertFalse(regularRow.untranscribedInfo!!.hasQuietReplies)
        assertEquals(listOf(source), regularRow.untranscribedClipIds)
        assertEquals(20.0, disk.speakers().single().getDouble("seconds"), 0.0)
        ledger.markMe(disk.speakers().single().getString("id"))
        drain(disk)
        assertEquals(source, published.single().clipId)
        assertTrue(speech.local.isEmpty())
        assertTrue(speech.ordinary.single().all { it == 500 / 32768f })
        assertTrue(ledger.waiting().single().untranscribedInfo!!.ownWords.isEmpty())
        val archived = disk.backupPcm(source, raw.size)
        assertTrue((first.first * 2 until (first.last + 1) * 2).all { archived[it] == 0.toByte() })
        assertEquals(DeleteConversationAudioResult.DELETED,
            disk.deleteConversationAudio(reply.id, reply.untranscribedClipIds.toSet()))
        val reopened = open()
        assertTrue(AudioLedger(reopened).waiting().isEmpty())
        assertFalse(reopened.hasStoredPcm(reply.clipIds.single()))
        assertEquals(listOf(source), reopened.clips().map { it.audioClipId() })
        assertEquals(1, reopened.transcripts().size)
        val remaining = reopened.pcm(source)
        assertTrue(first.all { remaining[it] == 0f })
        assertTrue(regular.all { remaining[it] == 500 / 32768f })
    }

    @Test fun aDeferredSuccessorProtectsBothHalvesOfSpeechAndTheMusicFilterAcrossRestart() {
        val disk = open()
        val prefix = 0 until 4_800
        val end = 3 * second
        val suffix = end - 4_800 until end
        val music = second until 2 * second
        val owner = disk.capture(ShortArray(end).tone(first).tone(suffix, 1_200))
        val next = disk.capture(ShortArray(end).tone(prefix, 2_300).tone(music, -3_400).tone(suffix, 40), at + 3_000)
        speech.find = { listOf(prefix, first, music, suffix) }
        val deferred = AudioProcessor(disk, Any(), speech).drain({ true }, waitForNext = { 900L }) {
            error("Not confirmed")
        }
        assertEquals(next, deferred?.clipId)
        assertEquals(listOf(suffix), speech.probed.single().second)
        assertEquals(AudioContinuation(owner, prefix.count()), disk.clip(next)!!.audioContinuation("previousAudio"))
        assertFalse(disk.clip(next)!!.getBoolean("analyzed"))
        drain()
        val after = open()
        assertEquals(listOf(prefix, music), speech.probed.last().second)
        assertTrue(speech.probed.all { (samples, _) -> samples.all { it == 0f } })
        val ledger = AudioLedger(after)
        assertEquals(2, ledger.waiting().size)
        val regular = ledger.listConversations().single { it.untranscribedInfo?.hasQuietReplies == false }
        assertEquals(listOf(owner), regular.untranscribedClipIds)
        val expected = FloatArray(9_600) { if (it < 4_800) 1_200 / 32768f else 2_300 / 32768f }
        val preview = ledger.conversationSample(regular.id, after.clips(), setOf(owner))!!
        assertArrayEquals(expected, preview.read(after), 0f)
        ledger.confirm(regular)
        drain()
        assertArrayEquals(expected, speech.ordinary.single(), 0f)
        assertTrue(speech.local.isEmpty())
        val final = open()
        val row = AudioLedger(final).waiting().last()
        assertEquals(DeleteConversationAudioResult.DELETED,
            final.deleteConversationAudio(row.id, row.untranscribedClipIds.toSet()))
        assertArrayEquals(expected, preview.read(final), 0f)
        final.deleteRecord(published.single().let { "record-${it.clipId}" })
        assertEquals(1, AudioLedger(open()).waiting().size)
        assertFalse(open().hasStoredPcm(owner))
        assertFalse(open().hasStoredPcm(next))
    }

    @Test fun onlyNewDailyMicrophoneBlocksReachTheDetectorAndAQuietBlockNeverJoinsTheRegularConversation() {
        val disk = open()
        val short = ShortArray(second).tone(first)
        disk.add(short, at, captureRun = "old", dailySession = "old", reviewQuietReplies = false)
        val call = CallRun(CallApp("test.meeting", 10020, "Conference", 1))
        disk.add(short, at + 2_000, captureRun = call.id, call = call)
        val meeting = disk.capture(short, at + 4_000)
        disk.saveClip(disk.clip(meeting)!!.put("meeting", "legacy"))
        val imported = disk.capture(short, at + 6_000)
        disk.saveClip(disk.clip(imported)!!.put("origin", "import"))
        // Leave a gap so both ordinary blocks still exercise the review eligibility checks.
        val regular = ShortArray(second).tone(0 until 12_000, 700)
        val head = disk.capture(regular, at + 8_000)
        disk.capture(short, at + 10_000)
        val tail = disk.capture(regular, at + 12_000)
        speech.find = { listOf(first) }
        drain(disk)
        assertEquals(3, speech.probed.size)
        val scenes = AudioLedger(open()).listConversations()
        assertEquals(2, scenes.size)
        assertEquals(listOf(head, tail), scenes.single { it.untranscribedInfo?.hasQuietReplies == false }.clipIds)
        assertEquals(at + 10_100, scenes.single { it.untranscribedInfo?.hasQuietReplies == true }.start)
        assertFalse(disk.clip(imported)!!.getBoolean("analyzed"))
        assertTrue(speech.local.isEmpty() && speech.ordinary.isEmpty())
    }

    @Test fun punctuationAndWithdrawalAreNotTranscriptsAndOnlyAVisibleRetryCanReopenEmptyAudio() {
        val disk = open()
        disk.capture(ShortArray(second).tone(first))
        speech.streaming = false
        speech.find = { listOf(first) }
        drain(disk)
        val ledger = AudioLedger(disk)
        val reply = ledger.waiting().single()
        ledger.confirm(reply)
        speech.decode = { "？！ 。 " }
        drain(disk)
        drain(disk)
        assertTrue(published.isEmpty() && disk.transcripts().isEmpty())
        assertEquals(1, speech.local.size)
        assertEquals(UntranscribedInfo.State.NO_WORDS, ledger.waiting().single().untranscribedInfo!!.state)
        assertThrows(AudioRetryRejected::class.java) { ledger.retryConfirmedClips(reply.id, true) }
        ledger.confirm(reply)
        speech.decode = { "已撤回" }
        drain(disk) { null }
        assertTrue(ledger.waiting().isEmpty())
        assertThrows(IllegalArgumentException::class.java) { ledger.confirm(reply) }
        drain()
        assertEquals(2, speech.local.size)
        assertTrue(published.isEmpty() && speech.ordinary.isEmpty() && open().transcripts().isEmpty())
    }

    @Test fun aRevocationDuringRecognitionDiscardsTheResultAndNeverAuthorizesTheNextClip() {
        val disk = open()
        disk.capture(ShortArray(second).tone(first))
        speech.find = { listOf(first) }
        drain(disk)
        val ledger = AudioLedger(disk)
        val row = ledger.waiting().single()
        ledger.confirm(row)
        speech.decode = {
            disk.conversation(row.id)!!.remove("userConfirmedClips")
            disk.save()
            "不要保存"
        }
        drain(disk)
        disk.capture(ShortArray(second).tone(first), at + 1_000)
        drain(disk)
        drain()
        assertEquals(1, speech.local.size)
        assertTrue(published.isEmpty() && speech.ordinary.isEmpty())
        val current = open()
        assertTrue(current.transcripts().isEmpty())
        assertFalse(current.indexText().contains("不要保存"))
        val waiting = AudioLedger(current).waiting()
        assertEquals(2, waiting.size)
        assertTrue(waiting.none { it.userConfirmed || it.transcribePending })
    }

    @Test fun previewGainIsBoundedAndNeverChangesStoredOrDecodedSpeech() {
        val disk = open()
        val range = 0 until 3_000
        val pattern = shortArrayOf(16, -32, 64)
        disk.capture(ShortArray(range.count()) { pattern[it % 3] })
        speech.find = { listOf(range) }
        drain(disk)
        val ledger = AudioLedger(disk)
        val row = ledger.waiting().single()
        val span = ledger.conversationSample(row.id, disk.clips(), row.clipIds.toSet())!!
        val raw = span.read(disk)
        val playback = span.read(disk).apply { raiseQuietPlayback() }
        assertArrayEquals(FloatArray(range.count()) { pattern[it % 3] / 256f }, playback, 0f)
        assertArrayEquals(raw, span.read(disk), 0f)
        val loud = floatArrayOf(-.75f, .1f)
        assertArrayEquals(loud, loud.copyOf().apply { raiseQuietPlayback() }, 0f)
        assertEquals(.0128f, floatArrayOf(.0001f).apply { raiseQuietPlayback() }.single(), .00001f)
        ledger.confirm(row)
        drain(disk)
        assertArrayEquals(raw, speech.local.single(), 0f)
    }

    @Test fun expirationDuringQueueOrInferenceNeverPublishesAndDoesNotReadTheNextExpiredReply() {
        val disk = open()
        disk.capture(ShortArray(3 * second).tone(first).tone(last))
        speech.find = { listOf(first, last) }
        drain(disk)
        val ledger = AudioLedger(disk)
        val rows = ledger.waiting()
        rows.forEach { ledger.confirm(it) }
        var now = rows.first().start + 86_400_000L
        speech.decode = { now = rows.last().start + 86_400_001L; "不应保存" }
        val worker = AudioProcessor(disk, Any(), speech, retentionDays = { 1 }, clock = { now })
        worker.drain({ true }) { error("Expired") }
        assertEquals(1, speech.local.size)
        assertTrue(disk.transcripts().isEmpty())
        assertFalse(disk.indexText().contains("不应保存"))
        disk.prune(1, now)
        val cold = open()
        assertTrue(cold.clips().isEmpty() && cold.conversations().isEmpty())
    }

    @Test fun failedLocalRecognitionNeedsAConfirmedRetryAndPreparedTextResumesWithoutASecondRecognition() {
        val disk = open()
        disk.capture(ShortArray(3 * second).tone(first).tone(last))
        speech.find = { listOf(first, last) }
        drain(disk)
        val ledger = AudioLedger(disk)
        val (row, other) = ledger.waiting()
        ledger.confirm(row)
        speech.decode = { error("Failed local decoder") }
        repeat(4) { drain(disk) }
        assertEquals(3, speech.local.size)
        assertEquals(mapOf(row.id to ManualTranscriptionStatus.FAILED), ledger.pendingTranscriptionStatuses())
        assertThrows(AudioRetryRejected::class.java) { ledger.retryConfirmedClips(other.id, true) }
        assertEquals(row.clipIds.toSet(), ledger.retryConfirmedClips(row.id, true))
        speech.decode = { "仅转写选中片段" }
        assertThrows(IllegalStateException::class.java) { drain(disk) { error("Interrupted publication") } }
        assertEquals(4, speech.local.size)
        assertTrue(open().transcripts().isEmpty())
        drain()
        assertEquals(4, speech.local.size)
        assertTrue(speech.ordinary.isEmpty())
        assertEquals(row.clipIds.single(), published.single().clipId)
        assertEquals(listOf(other.id), AudioLedger(open()).waiting().map { it.id })
    }

    @Test fun aFailedQuietPassCannotBlockOrdinarySpeechOrDiscardAnOtherwiseUnanalysedBlock() {
        val disk = open()
        val regular = disk.capture(ShortArray(second) { 1_000 })
        val silent = disk.capture(ShortArray(second).tone(first), at + 3_000)
        speech.find = { error("Failed optional detector") }
        drain(disk)
        assertTrue(disk.clip(regular)!!.getBoolean("analyzed"))
        assertFalse(disk.clip(silent)!!.getBoolean("analyzed"))
        assertTrue(disk.exists(silent))
        speech.find = { listOf(first) }
        drain(disk)
        assertEquals(at + 3_100, AudioLedger(disk).waiting().single().start)
        assertTrue(disk.exists(regular))
    }

    @Test fun aCaptureDuringPendingDeletionCannotExposeUnrelatedOlderAudioOrBorrowItsConsent() {
        val disk = UntranscribedConversationTest.FakeAudioStore()
        val deletion = PendingActivityAudio(listOf(AudioRecordDeletion("old-record", "source-old")))
        fun capture(start: Long, stamp: String?): String {
            val id = disk.addClip(start, FloatArray(second) { if (it in first) .001f else 0f })
            val row = disk.clip(id)!!.put("dailySession", "daily").put("captureRun", "new-run")
                .put(REVIEW_QUIET, true)
            if (stamp != null) row.put(CAPTURE_DURING_ERASURE, stamp)
            disk.saveClip(row)
            return id
        }
        val old = capture(at, null)
        val current = capture(at + 1_000, deletion.stamp)
        fun visible() = deletion.available(disk, mapOf("old-record" to old)) { "source-$it" }
        speech.find = { listOf(first) }
        drain(visible())
        disk.reload()
        val view = visible()
        val row = AudioLedger(view).waiting().single()
        assertEquals(at + 1_100, row.start)
        assertFalse(disk.exists(current))
        assertEquals(row.clipIds.single(), view.clips().single().audioClipId())
        assertFalse(view.exists(old))
        assertTrue(disk.exists(old))
        assertFalse(disk.clip(old)!!.getBoolean("analyzed"))
        assertTrue(speech.local.isEmpty() && published.isEmpty())
        AudioLedger(view).confirm(row)
        drain(visible())
        assertEquals(row.clipIds.single(), published.single().clipId)
        assertFalse(disk.clip(old)!!.getBoolean("analyzed"))
    }

    @Test fun failedFirstOrSecondClassificationCannotCommitAPartialSplitAcrossRestarts() {
        speech.streaming = false
        val pcm = ShortArray(5 * second)
        val syllable = syntheticSyllable()
        for (i in syllable.indices) {
            val value = (syllable[i] * 32768).toInt().toShort()
            pcm[second + i] = value
            pcm[3 * second + i] = value
        }
        val id = open().capture(pcm)
        val original = open().pcm(id)
        for (failAt in 1..3) {
            var calls = 0
            speech.find = { input ->
                QuietReplies.find(input, emptyList(), { listOf(it.indices) }) {
                    if (++calls == failAt) error("Interrupted sound classification")
                    mapOf(0 to .95f)
                }
            }
            drain()
            val restored = open()
            if (failAt <= 2) {
                assertEquals(failAt, calls)
                assertArrayEquals(original, restored.pcm(id), 0f)
                assertEquals(failAt, restored.clip(id)!!.getInt(AUDIO_FAILURES))
                assertTrue(AudioLedger(restored).waiting().isEmpty())
            } else {
                assertFalse(restored.hasStoredPcm(id))
                assertEquals(2, AudioLedger(restored).waiting().size)
            }
        }
        assertTrue(published.isEmpty())
    }

    private fun confirmedWithOnset(): String {
        val disk = open()
        val id = disk.capture(ShortArray(second).tone(3_000 until 8_000).tone(8_000 until second, 120))
        speech.streaming = false
        speech.regular = { listOf(VoiceSegment(8_000, it.copyOfRange(8_000, second), floatArrayOf(1f, 0f))) }
        speech.find = { listOf(3_000 until 8_000) }
        drain(disk)
        val ledger = AudioLedger(disk)
        ledger.confirm(ledger.listConversations().single())
        return id
    }

    @Test fun confirmationOfAnOnsetDoesNotAuthorizeReadingAfterExpiration() {
        confirmedWithOnset()
        AudioProcessor(open(), Any(), speech, retentionDays = { 1 }, clock = { at + 86_401_000L })
            .drain({ true }) { error("Expired") }
        assertTrue(speech.local.isEmpty())
    }

    @Test fun aSelectedOnsetThatExpiresDuringInferenceCannotPublish() {
        val id = confirmedWithOnset()
        var now = at + 86_399_999L
        speech.decode = { now += 2_000L; "不可发布" }
        AudioProcessor(open(), Any(), speech, retentionDays = { 1 }, clock = { now })
            .drain({ true }) { error("Expired") }
        assertEquals(1, speech.local.size)
        assertFalse(open().clip(id)!!.has("selectedLead"))
        assertFalse(open().indexText().contains("不可发布"))
    }

    @Test fun aPreparedSelectedOnsetCannotResumePublishingAfterExpiry() {
        val id = confirmedWithOnset()
        assertThrows(IllegalStateException::class.java) { drain() { error("Simulated publication failure") } }
        assertTrue(open().clip(id)!!.getBoolean("selectedLead"))
        AudioProcessor(open(), Any(), speech, retentionDays = { 1 }, clock = { at + 86_401_000L })
            .drain({ true }) { error("Expired") }
        assertEquals(1, speech.local.size)
        assertTrue(open().transcripts().isEmpty())
    }
}
