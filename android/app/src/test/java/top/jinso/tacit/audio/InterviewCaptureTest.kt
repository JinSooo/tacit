package top.jinso.tacit.audio

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.UUID
import javax.crypto.spec.SecretKeySpec

class InterviewCaptureTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 31 }, "AES") }
    private fun open() = jvmAudioStore(temp.root, key)
    private val stamp = 1_800_000_000_000L
    private val late = stamp + 10L * 86_400_000L
    private val pcm = ShortArray(SAMPLE_RATE) { (it % 21 + 1).toShort() }

    @Test fun onlyAnExplicitTakeCanStartAndStaleEndCannotStopAnotherOne() {
        var elapsed = 5_000L
        val sessions = InterviewCapture { elapsed }
        assertFalse(sessions.start(7, true))
        assertEquals(InterviewCapture.Boundary.CONTINUE, sessions.afterRead(7, null, false))
        assertNull(sessions.current(7))
        assertFalse(sessions.start(6, true))
        assertTrue(sessions.start(7, true))
        val first = checkNotNull(sessions.current(7))
        assertEquals(InterviewCapture.Boundary.REOPEN, sessions.afterRead(7, null, false))
        assertEquals(InterviewCapture.Boundary.CONTINUE, sessions.afterRead(7, first, false))
        assertTrue(first.keep)
        assertFalse(sessions.start(7, false))
        assertNull(sessions.current(8))
        sessions.end(first.id)
        assertNull(sessions.current(7))
        assertFalse(sessions.start(7, true))
        assertEquals(InterviewCapture.Boundary.REOPEN, sessions.afterRead(7, first, false))
        sessions.afterRead(7, null, false)
        assertTrue(sessions.start(7, false))
        val second = checkNotNull(sessions.current(7))
        assertFalse(second.keep)
        assertNotEquals(first.id, second.id)
        sessions.end(first.id)
        sessions.interrupt(6)
        assertEquals(second, sessions.current(7))
        elapsed += INTERVIEW_LIMIT_MINUTES * 60_000L - 1
        assertEquals(second, sessions.current(7))
        elapsed++
        assertNull(sessions.current(7))
        assertNull(sessions.state.value)
        elapsed -= INTERVIEW_LIMIT_MINUTES * 60_000L
        assertNull(sessions.current(7))
        sessions.afterRead(7, null, false)
        assertTrue(sessions.start(7, true))
        val interrupted = sessions.current(7)
        assertEquals(InterviewCapture.Boundary.INTERRUPT, sessions.afterRead(7, interrupted, true))
        assertNull(sessions.current(7))
        sessions.afterRead(7, null, false)
        assertTrue(sessions.start(7, true))
        sessions.afterRead(7, null, true)
        assertNull(sessions.current(7))
        sessions.afterRead(7, null, false)
        assertTrue(sessions.start(7, true))
        sessions.interrupt(7)
        sessions.afterRead(7, null, false)
        assertNull(sessions.current(7))
        assertNull(InterviewCapture { elapsed }.current(7))
    }

    @Test fun ordinaryAndAutomaticRestartsCallsImportsAndLegacySessionsNeverInheritAnInterview() {
        val disk = open()
        val take = UUID.randomUUID().toString()
        val keep = disk.add(pcm, stamp, captureRun = "new-run", firstFrame = 0, dailySession = take, keepInterview = true)
        val call = CallRun(CallApp("test.voice", 10010, "Room", 1))
        val others = listOf(
            disk.add(pcm, stamp - 2_000, captureRun = "ambient", firstFrame = 0, dailySession = take),
            disk.add(pcm, stamp + 2_000, captureRun = "restored", firstFrame = 0, dailySession = take),
            disk.add(pcm, stamp + 4_000, captureRun = call.id, firstFrame = 0, call = call, dailySession = take, keepInterview = true),
            disk.add(pcm, stamp + 6_000, dailySession = take, keepInterview = true),
            disk.add(pcm, stamp + 8_000, captureRun = "old-run", firstFrame = 0, dailySession = "legacy", keepInterview = true),
            disk.add(pcm, stamp + 10_000),
        )
        assertEquals(setOf(keep), disk.keptRecordings(7).single().ids)
        assertFalse(disk.clip(keep)!!.automaticCall())
        assertFalse(AudioLedger(disk).isClipConfirmed(disk.clip(keep)!!))
        val next = open()
        next.prune(7, late)
        assertEquals(setOf(keep), next.keptRecordings(7).single().ids)
        assertTrue(next.playable(keep))
        assertTrue(others.none(next::hasStoredPcm))
    }

    @Test fun authenticatedCheckpointsRetainOnlyCheckedFramesAndNeverRestartTheChoice() {
        val disk = open()
        val session = UUID.randomUUID().toString()
        val block = DailyBlock(stamp, "run", 0, session, null, keepInterview = true)
        val ordinary = DailyBlock(stamp + 2_000, "other", 0, session, null)
        val alreadyDue = DailyBlock(stamp - 14L * 86_400_000L, "old", 0, session, null, keepInterview = true)
        listOf(block, ordinary, alreadyDue).forEach { disk.dailyJournal.append(it, 0, pcm) }
        val restored = open()
        restored.recoverDailyAudio(7, stamp + 6_000) { AudioStage.QUEUE }
        assertFalse(restored.hasStoredPcm(alreadyDue.id))
        assertTrue(restored.playable(ordinary.id))
        assertEquals(setOf(block.id), restored.keptRecordings(7).single().ids)
        val resumed = restored.add(pcm, stamp + 4_000, captureRun = "new", firstFrame = 0, dailySession = session)
        val next = open()
        next.prune(7, late)
        assertTrue(next.playable(block.id))
        assertFalse(next.playable(ordinary.id))
        assertFalse(next.playable(resumed))
        next.clear()
        val after = open()
        after.recoverDailyAudio(0, late) { AudioStage.QUEUE }
        assertTrue(after.clips().isEmpty())
        assertFalse(after.hasStoredPcm(block.id))
    }

    @Test fun keepingAnInterviewDoesNotPermitAsrOrFurtherProcessingPastTheDeadline() {
        val disk = open()
        val session = UUID.randomUUID().toString()
        val id = disk.add(pcm, stamp, captureRun = "chosen", firstFrame = 0, dailySession = session, keepInterview = true)
        var analyses = 0
        val detector = object : SpeechEngine {
            override fun segments(pcm: FloatArray): List<VoiceSegment> {
                analyses++
                return listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
            }
            override fun transcribe(samples: FloatArray): String = error("No ASR permission")
        }
        fun drain(at: Long) = AudioProcessor(disk, Any(), detector, retentionDays = { 7 }, clock = { at })
            .drain({ true }) { error("Nothing may be published") }
        drain(late)
        assertEquals(0, analyses)
        drain(stamp + 5000)
        assertEquals(1, analyses)
        val clip = checkNotNull(disk.clip(id))
        val scene = clip.getString("conversation")
        assertFalse(AudioLedger(disk).isClipConfirmed(clip))
        AudioLedger(disk).confirmConversation(scene, setOf(id))
        drain(late)
        disk.prune(7, late)
        val reloaded = open()
        val ledger = AudioLedger(reloaded)
        assertNull(ledger.meVoice())
        assertFalse(ledger.eligible(reloaded.clip(id)!!, true))
        assertThrows(IllegalArgumentException::class.java) { ledger.confirmConversation(scene, setOf(id)) }
        assertNotNull(ledger.conversationSample(scene, reloaded.clips()))
        assertTrue(ledger.listConversations().single().untranscribedInfo!!.playbackOnly)
        assertTrue(reloaded.transcripts().isEmpty())
    }

    @Test fun rejectedPublicationCannotReappearAsUntranscribedAudioWhenOrdinaryRetentionEnds() {
        finishRecognition("纸船已撤回", keep = false)
    }

    @Test fun aConfirmedEmptyRecognitionDoesNotLoseItsSelectedOriginal() {
        finishRecognition("？！", keep = true)
    }

    private fun finishRecognition(text: String, keep: Boolean) {
        val disk = open()
        val id = disk.add(pcm, stamp, captureRun = "interview", firstFrame = 0,
            dailySession = UUID.randomUUID().toString(), keepInterview = true)
        val stale = disk.keptRecordings(7).single().parts.single()
        var rejected = 0
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
            override fun transcribe(samples: FloatArray) = text
        }
        fun drain() = AudioProcessor(disk, Any(), speech, retentionDays = { 7 }, clock = { stamp + 5000 })
            .drain({ true }) { rejected++; null }
        drain()
        val ledger = AudioLedger(disk)
        val scene = disk.clip(id)!!.getString("conversation")
        ledger.confirmConversation(scene, setOf(id))
        drain()
        assertEquals(if (keep) 0 else 1, rejected)
        assertTrue(disk.transcripts().isEmpty())
        assertNull(disk.interviewSamples(stale))
        val reopened = open()
        reopened.prune(7, late)
        assertEquals(keep, reopened.hasStoredPcm(id))
        assertNull(reopened.interviewSamples(stale))
        if (keep) {
            val part = reopened.keptRecordings(7).single().parts.single()
            assertNotNull(reopened.interviewSamples(part))
            assertFalse(reopened.exists(id))
        } else assertTrue(reopened.keptRecordings(7).isEmpty())
    }

    @Test fun retiringAnUnpublishedDraftDropsTextWithoutOpeningANewPlaybackRoute() {
        for (redacted in listOf(false, true)) {
            val dir = temp.newFolder()
            val disk = jvmAudioStore(dir, key)
            val id = disk.add(pcm, stamp, captureRun = "interview", firstFrame = 0,
                dailySession = UUID.randomUUID().toString(), keepInterview = true)
            val clip = disk.clip(id)!!.put("conversation", "room").put("analyzed", true).put("textPrepared", true)
            clip.getJSONArray("utterances").put(JSONObject().put("speaker", "a").put("start", 0)
                .put("length", pcm.size).put("text", if (redacted) "[已脱敏]" else "纸船").put("done", false))
            disk.saveClip(clip)
            val reopened = jvmAudioStore(dir, key)
            reopened.prune(7, late)
            if (redacted) {
                assertFalse(reopened.hasStoredPcm(id))
                assertTrue(reopened.keptRecordings(7).isEmpty())
            } else {
                val part = reopened.keptRecordings(7).single().parts.single()
                assertFalse(reopened.clip(id)!!.getJSONArray("utterances").getJSONObject(0).has("text"))
                assertNull(reopened.interviewSamples(part))
                assertNull(AudioLedger(reopened).conversationSample("room", reopened.clips()))
                assertTrue(reopened.changeRecordingRetention(reopened.keptRecordings(7).single(), 7,
                    { _, _ -> true }, true) { late })
                assertFalse(reopened.hasStoredPcm(id))
            }
        }
    }

    @Test fun noSpeechDoesNotExpandBackupAndOnlyExplicitlyKeptOriginalSurvives() {
        val disk = open()
        val held = disk.add(pcm, stamp, captureRun = "chosen", firstFrame = 0,
            dailySession = UUID.randomUUID().toString(), keepInterview = true)
        val daily = disk.add(pcm, stamp + 2_000)
        val detector = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = emptyList<VoiceSegment>()
            override fun transcribe(samples: FloatArray): String = error("No speech")
        }
        AudioProcessor(disk, Any(), detector).drain({ true }) { error("No speech") }
        assertTrue(disk.playable(held))
        assertFalse(disk.exists(held))
        assertFalse(disk.hasStoredPcm(daily))
        assertTrue(runCatching { disk.backupPcm(held, pcm.size) }.isFailure)
        val next = open()
        next.prune(7, late)
        assertTrue(next.playable(held))
        assertFalse(next.exists(held))
        val part = next.keptRecordings(7).single().parts.single()
        assertArrayEquals(FloatArray(pcm.size) { pcm[it] / 32768f }, next.interviewSamples(part), 0f)
        assertNull(next.interviewSamples(part.copy(start = part.start - 1)))
        assertTrue(next.changeRecordingRetention(next.keptRecordings(7).single(), 7, { _, _ -> true }, true) { late })
        assertFalse(open().hasStoredPcm(held))
        assertNull(open().interviewSamples(part))
    }
}
