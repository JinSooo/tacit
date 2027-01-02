package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.util.UUID
import javax.crypto.spec.SecretKeySpec

/** Uses the production encrypted PCM store with the file-backed JVM index. */
class RecordingRetentionTest {
    @get:Rule val temp = TemporaryFolder()
    private val start = 1_800_000_000_000L
    private val during = start + 60_000
    private val expired = start + 8 * 86_400_000L
    private val days = 7
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 42 }, "AES") }
    private val samples = ShortArray(SAMPLE_RATE) { (it + 1).toShort() }
    private val decoded = FloatArray(samples.size) { samples[it] / 32768f }
    private val present = { _: String, _: String -> true }
    private val protection = AudioCleanupProtection()
    private fun open(dir: File = temp.root) = jvmAudioStore(dir, key)
    private fun String.pcm(dir: File = temp.root) = dir.resolve("$this.pcm.enc")

    private fun EncryptedAudioStore.publish(scene: String = "room", root: String = "r", time: Long = start,
        continuation: AudioContinuation? = null): String {
        val id = add(samples, time, captureRun = continuation?.let { "run" })
        val voice = speakers().firstOrNull() ?: JSONObject().put("id", "v").put("me", true)
            .putVector("vector", floatArrayOf(1f, 0f)).put("segments", 1).put("seconds", 1)
            .put("conversations", JSONArray(listOf(scene))).also(::addSpeaker)
        if (conversation(scene) == null) addConversation(JSONObject().put("id", scene)
            .put("labels", JSONObject().put("v", 1)))
        val line = JSONObject().put("speaker", "v").put("start", 0).put("length", samples.size)
            .put("done", true).put("record", root).put("text", "纸船")
        if (continuation != null) line.put("nextAudio", continuation.json())
        val clip = clip(id)!!.put("analyzed", true).put("conversation", scene)
            .put("utterances", JSONArray().put(line))
        AudioLedger(this).persistTranscript(clip, root)
        line.remove("text")
        commit(listOf(clip), listOf(voice))
        return id
    }

    private fun EncryptedAudioStore.review(vararg roots: String) =
        requireNotNull(reviewRecording(roots.toSet().ifEmpty { setOf("r") }, days, during, present))

    private fun EncryptedAudioStore.choose(review: RecordingReview = review()) =
        assertTrue(changeRecordingRetention(review, days, present) { during })

    @Test fun sharedFixtureRunsAgainstEncryptedFilesAndReopenedIndex() {
        val fixture = JSONArray(File("../../schema/fixtures/recording-retention.json").readText()).objects()
        assertTrue(fixture.isNotEmpty())
        for (case in fixture) {
            val description = case.getString("name")
            val dir = temp.newFolder()
            val disk = open(dir)
            val id = disk.publish()
            if (case.getBoolean("kept")) disk.choose()
            val at = if (case.getBoolean("expired")) expired else during
            val reopened = open(dir)
            reopened.prune(days, at)
            if (case.getBoolean("manualDelete")) {
                assertTrue(reopened.deleteBetween(start - 1, start + 2_000, setOf("r")))
            }
            val after = open(dir)
            after.prune(days, at)
            val removed = case.getBoolean("remove")
            assertEquals(description, !removed, id.pcm(dir).isFile)
            assertEquals(description, !removed, after.playable(id))
            assertEquals(description, !removed, after.clip(id) != null)
            if (!removed) assertArrayEquals(description, decoded, after.pcm(id), 0f)
            if (!case.getBoolean("manualDelete")) assertEquals(description, "r", after.transcripts().single().getString("recordId"))
        }
    }

    @Test fun exactSceneSkipsOldSpacePreviewAndExpiryButDoesNotKeepAnotherSceneAtTheSameTime() {
        val disk = open()
        val selected = disk.publish()
        val other = disk.publish("two", "b")
        val stale = disk.publishedAudioPreview(protection, present)
        assertEquals(setOf(selected, other), stale.clipIds)
        disk.choose()
        assertEquals(listOf(start), disk.retentionTimes())
        assertEquals(setOf(other), disk.publishedAudioPreview(protection, present).clipIds)
        disk.reclaimPublishedAudio(stale, protection, present)
        assertFalse(other.pcm().exists())
        val kept = open()
        kept.prune(days, expired)
        assertTrue(kept.retentionTimes().isEmpty())
        assertEquals(setOf(selected), kept.keptRecordings(days).single().ids)
        assertNull(kept.interviewSamples(kept.keptRecordings(days).single().parts.single()))
        assertArrayEquals(decoded, kept.pcm(selected), 0f)
        val ledger = AudioLedger(kept)
        val detail = ledger.renderDetails(mapOf("r" to "我：纸船"), retentionDays = days, now = expired,
            hasPlayableRecord = present).getValue("r")
        val target = detail.audio.values.single()
        assertNull(target.expiresAt)
        assertNotNull(ledger.playableUtterance(target.audio, days, present))
        assertNull(ledger.retainedUtterance(target.audio, 0, present))
        assertFalse(kept.exists(selected))
        assertTrue(runCatching { kept.backupPcm(selected, samples.size) }.isFailure)
        val widened = open()
        widened.prune(0, expired)
        assertTrue(widened.playable(selected))
        assertFalse(widened.exists(selected))
        assertTrue(AudioQueries(widened, AudioLedger(widened), { 0 }).listSpeakers().none { it.sampleAvailable })
    }

    @Test fun releaseResumesOriginalDateAndRequiresFreshApprovalIfAlreadyDue() {
        for (afterDeadline in listOf(false, true)) {
            val dir = temp.newFolder()
            val disk = open(dir)
            val id = disk.publish()
            val stale = disk.review()
            disk.choose(stale)
            val held = disk.keptRecordings(days).single()
            assertFalse(disk.changeRecordingRetention(held, 2, present, true) { during })
            val now = if (afterDeadline) expired else during
            if (afterDeadline) {
                assertFalse(disk.changeRecordingRetention(held, days, present) { now })
                assertTrue(id.pcm(dir).exists())
            }
            assertTrue(disk.changeRecordingRetention(held, days, present, afterDeadline) { now })
            val next = open(dir)
            assertTrue(next.keptRecordings(days).isEmpty())
            assertEquals(!afterDeadline, id.pcm(dir).exists())
            next.prune(days, start + days * 86_400_000L + 1L)
            assertFalse(id.pcm(dir).exists())
            assertFalse(next.changeRecordingRetention(stale, days, present) { during })
            assertEquals("r", next.transcripts().single().getString("recordId"))
        }
    }

    @Test fun reviewBindsEveryOriginalAndRefusesPartialStalePrivateOrDamagedSelections() {
        val disk = open()
        val first = disk.publish()
        val single = disk.review()
        val second = disk.publish(root = "b", time = start + 2_000)
        assertNull(disk.reviewRecording(setOf("r"), days, during, present))
        assertFalse(disk.changeRecordingRetention(single, days, present) { during })
        val both = disk.review("r", "b")
        assertEquals(setOf(first, second), both.ids)
        assertFalse(disk.changeRecordingRetention(both, days, { _, root -> root != "b" }) { during })
        var withdrawn = false
        assertFalse(disk.changeRecordingRetention(both, days, { _, _ -> !withdrawn },
            commitIfCurrent = { write -> withdrawn = true; write() }) { during })
        assertTrue(withdrawn)
        assertTrue(open().keptRecordings(days).isEmpty())
        assertFalse(disk.changeRecordingRetention(both, days, present) { expired })
        var checks = 0
        assertFalse(disk.changeRecordingRetention(both, days, present) { if (++checks > 1) expired else during })
        val updated = open()
        updated.saveClip(updated.clip(second)!!.put("captureRun", "replacement"))
        assertFalse(disk.changeRecordingRetention(both, days, present) { during })
        assertTrue(open().keptRecordings(days).isEmpty())
        val current = updated.review("r", "b")
        val bytes = second.pcm().readBytes()
        bytes[bytes.lastIndex] = (bytes.last().toInt() xor 1).toByte()
        second.pcm().writeBytes(bytes)
        assertFalse(runCatching { updated.changeRecordingRetention(current, days, present) { during } }.getOrDefault(false))
        assertTrue(open().keptRecordings(days).isEmpty())
        assertTrue(second.pcm().delete())
        assertNull(updated.reviewRecording(setOf("r", "b"), days, during, present))
        updated.prune(days, expired)
        assertFalse(first.pcm().exists())
        assertFalse(updated.changeRecordingRetention(current, days, present) { during })
    }

    @Test fun aCrossFileSentenceKeepsAndPlaysBothVerifiedEndsAndLosesBothWhenDeleted() {
        val disk = open()
        val next = disk.add(samples, start + 1_000, captureRun = "run")
        val tail = AudioContinuation(next, samples.size / 2)
        val id = disk.publish(continuation = tail)
        assertNull(disk.reviewRecording(setOf("r"), days, during, present))
        disk.saveClip(disk.clip(next)!!.put("conversation", "room").put("analyzed", true)
            .put("previousAudio", AudioContinuation(id, tail.samples).json()))
        val review = disk.review()
        assertEquals(setOf(id, next), review.ids)
        disk.choose(review)
        val reopened = open()
        reopened.prune(days, expired)
        val audio = AudioLedger(reopened).renderDetails(mapOf("r" to "我：纸船"), retentionDays = days,
            now = expired, hasPlayableRecord = present).getValue("r").audio.values.single().audio
        assertEquals(tail, audio.continuation)
        assertArrayEquals(decoded + decoded.copyOf(tail.samples),
            reopened.joinAudio(reopened.pcm(id), 0, samples.size, audio.continuation), 0f)
        assertTrue(reopened.deleteBetween(start, start + 2_000, setOf("r")))
        assertFalse(id.pcm().exists())
        assertFalse(next.pcm().exists())
        assertTrue(open().keptRecordings(days).isEmpty())
    }

    @Test fun deletingAPublicationBehindAnOpenDialogCannotGrantNewProtection() {
        val disk = open()
        val id = disk.publish()
        val reviewed = disk.review()
        JsonFileAudioIndex(temp.root.resolve(AUDIO_INDEX_DB)).use { db ->
            db.write(AudioIndexChange().apply { removedTranscripts.add("r") })
        }
        assertFalse(disk.changeRecordingRetention(reviewed, days, present) { during })
        val reopened = open()
        reopened.prune(days, expired)
        assertFalse(reopened.hasStoredPcm(id))
    }

    @Test fun explicitSourceOrTimePurgeWinsOverTheLocalChoiceEvenAfterReopening() {
        for (bySource in listOf(true, false)) {
            val dir = temp.newFolder()
            val disk = open(dir)
            val id = disk.publish()
            val other = disk.publish("other", "s", start + 2_000)
            val reviewed = disk.review()
            disk.choose(reviewed)
            disk.choose(disk.review("s"))
            disk.prune(days, expired)
            val reopened = open(dir)
            if (bySource) reopened.applyExplicitCleanup(null, setOf("wire-$id")) { "wire-$it" }
            else reopened.applyExplicitCleanup(start + 1_000, emptySet()) { "wire-$it" }
            val after = open(dir)
            assertFalse(after.hasStoredPcm(id))
            assertFalse(after.changeRecordingRetention(reviewed, days, present) { during })
            assertTrue(after.playable(other))
            assertEquals(setOf(other), after.keptRecordings(days).single().ids)
        }
    }

    @Test fun failedIndexCommitCannotProtectAnyPartOrPretendToReleaseIt() {
        val original = open()
        original.publish()
        original.publish(root = "b", time = start + 2_000)
        val choice = original.review("r", "b")
        fun faulty(lostReply: Boolean) = EncryptedAudioStore(temp.root, key, openIndex = { file, _, _ ->
            val db = JsonFileAudioIndex(file)
            object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    if (change.clips.isNotEmpty()) {
                        if (lostReply) db.write(change)
                        throw IOException("index unavailable")
                    }
                    db.write(change)
                }
            }
        }, syncDirectory = {})
        val failing = faulty(false)
        assertThrows(IOException::class.java) { failing.choose(choice) }
        assertTrue(failing.keptRecordings(days).isEmpty())
        assertTrue(open().keptRecordings(days).isEmpty())
        faulty(true).choose(choice)
        val held = open().keptRecordings(days).single()
        assertThrows(IOException::class.java) { faulty(false).choose(held) }
        assertEquals(held, open().keptRecordings(days).single())
        faulty(true).choose(held)
        assertTrue(open().keptRecordings(days).isEmpty())
    }

    @Test fun invalidRetentionMetadataCannotFollowAnotherClipOrASubstituteCapture() {
        val disk = open()
        val id = disk.publish()
        disk.choose()
        val other = disk.add(samples, start)
        val source = disk.clip(id)!!
        val target = disk.clip(other)!!
        target.put("keptOriginal", source.getJSONObject("keptOriginal"))
        source.put("captureRun", "replacement")
        disk.save(source, target)
        val reloaded = open()
        reloaded.prune(days, expired)
        assertFalse(reloaded.hasStoredPcm(id))
        assertFalse(reloaded.hasStoredPcm(other))
    }

    @Test fun privacyRevocationAndExplicitClearWinEvenAfterExpiryAndReopen() {
        val disk = open()
        val a = disk.publish()
        val b = disk.publish("other", "s", start + 1_000)
        disk.choose()
        disk.choose(disk.review("s"))
        disk.prune(days, expired)
        val private = EncryptedAudioStore(temp.root, key,
            openIndex = { file, _, _ -> JsonFileAudioIndex(file) }, syncDirectory = {},
            withdrawnRecordings = { it.intersect(setOf("r")) })
        private.prune(0, expired)
        assertFalse(private.hasStoredPcm(a))
        assertTrue(private.playable(b))
        assertEquals(setOf("s"), private.keptRecordings(days).single().roots)
        private.clear()
        val after = open()
        assertTrue(after.clips().isEmpty())
        assertTrue(after.keptRecordings(0).isEmpty())
        assertFalse(after.hasStoredPcm(b))
        assertEquals(setOf("r", "s"), after.transcripts().map { it.getString("recordId") }.toSet())
    }
}
