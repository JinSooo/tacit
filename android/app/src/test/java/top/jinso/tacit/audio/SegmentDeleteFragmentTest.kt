package top.jinso.tacit.audio

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.sync.syncExplicitCleanup
import java.io.File
import java.io.IOException
import javax.crypto.spec.SecretKeySpec

/** Real encrypted PCM and the production segment row swap. The JVM substitutes only the index database. */
class SegmentDeleteFragmentTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 9 }, "AES") }
    private val id = "00000000-0000-0000-0000-000000000111"
    private val next = "00000000-0000-0000-0000-000000000222"
    private val previous = "00000000-0000-0000-0000-000000000333"
    private val root = "01JF" + "0".repeat(20) + "R1"
    private val left = "01JF" + "0".repeat(20) + "F1"
    private val right = "01JF" + "0".repeat(20) + "F2"
    private val unit = SAMPLE_RATE / 100
    private val first = unit until 3 * unit
    private val middle = 5 * unit until 7 * unit
    private val last = 9 * unit until 12 * unit
    private val samples = ShortArray(12 * unit) { (it + 1).toShort() }
    private val following = ShortArray(4 * unit) { (it + 3000).toShort() }
    private fun ShortArray.decoded() = FloatArray(size) { this[it] / 32768f }
    private fun FloatArray.silence(range: IntRange) = apply { fill(0f, range.first, range.last + 1) }

    private fun row(range: IntRange, text: String) = JSONObject().put("speaker", "v").put("text", text)
        .put("start", range.first).put("length", range.last + 1 - range.first)

    private fun split(dir: File, outgoing: Boolean = false, incoming: Boolean = false,
        keepBeforeCut: Boolean = false): EncryptedAudioStore {
        val store = jvmAudioStore(dir, key)
        store.addConversation(JSONObject().put("id", "scene").put("labels", JSONObject().put("v", 1)))
        fun publish(clipId: String, start: Long, pcm: ShortArray, record: String, rows: List<JSONObject>,
            owner: String? = null) {
            store.add(pcm, start, captureRun = "run", id = clipId)
            val clip = store.clip(clipId)!!.put("analyzed", true).put("conversation", "scene")
                .put("utterances", JSONArray(rows))
            if (owner != null) clip.put("previousAudio", AudioContinuation(owner, unit).json())
            AudioLedger(store).persistTranscript(clip, record)
            rows.forEach { it.remove("text"); it.put("record", record).put("done", true) }
            store.save(clip)
        }
        if (incoming) publish(previous, 1980, ShortArray(2 * unit) { 8 }, "prior",
            listOf(row(0 until 2 * unit, "开头").put("nextAudio", AudioContinuation(id, unit).json())))
        val tail = row(last, "风车")
        if (outgoing) tail.put("nextAudio", AudioContinuation(next, unit).json())
        publish(id, 2000, samples, root, listOf(row(first, "纸船"), row(middle, "灯笼"), tail),
            previous.takeIf { incoming })
        if (outgoing) publish(next, 2120, following, "neighbor", listOf(row(2 * unit until 3 * unit, "树叶")), id)
        if (keepBeforeCut) {
            val choice = requireNotNull(store.reviewRecording(setOf(root), 7, 3000L) { _, _ -> true })
            assertTrue(store.changeRecordingRetention(choice, 7, { _, _ -> true }) { 3000L })
            store.prune(7, 10L * 86_400_000L)
        }
        val blocks = listOf(SegmentDeleteBlock(id, 0, samples.size, File(dir, "$id.pcm.enc").cutDigest())) +
            if (outgoing) listOf(SegmentDeleteBlock(next, samples.size.toLong(), following.size,
                File(dir, "$next.pcm.enc").cutDigest())) else emptyList()
        val plan = SegmentDeletePlan("hub", "cut", "phone", "v1", 0, 1, middle.first.toLong()..middle.last.toLong(),
            blocks, listOf(SegmentRoot(root, id, listOf(SegmentFragment(left, "one", listOf(0)),
                SegmentFragment(right, "two", listOf(2))))))
        val swap = SegmentIndexRows(store.indexDbOrNull()!!)
        val entry = swap.entry(plan)
        store.silenceSamples(id, listOf(middle))
        store.segmentExclusive {
            store.segmentFence(blocks.map { it.id }, true)
            swap.apply(plan, entry)
            store.segmentFence(emptyList(), false)
        }
        assertArrayEquals(samples.decoded().silence(middle), store.pcm(id), 0f)
        assertFalse(store.indexText().contains("灯笼"))
        return store
    }

    @Test fun cuttingKeptAudioAfterExpiryErasesTheChosenSamplesAndKeepsOnlyTheRemainingLinesPlayable() {
        val dir = temp.newFolder()
        split(dir, keepBeforeCut = true)
        val reopened = jvmAudioStore(dir, key)
        reopened.prune(7, 12L * 86_400_000L)
        val selection = reopened.keptRecordings(7).single()
        assertEquals(setOf(left, right), selection.roots)
        assertNull(reopened.transcript(root))
        val ledger = AudioLedger(reopened)
        val details = ledger.renderDetails(mapOf(left to "对方：纸船", right to "对方：风车"),
            retentionDays = 7, now = 12L * 86_400_000L, hasPlayableRecord = { _, _ -> true })
        for ((record, range) in listOf(left to first, right to last)) {
            val line = details.getValue(record).audio.values.single()
            assertNotNull(ledger.playableUtterance(line.audio, 7) { _, _ -> true })
            assertNull(ledger.retainedUtterance(line.audio, 0) { _, _ -> true })
            assertEquals(range, line.audio.startSample until line.audio.endSample)
        }
        assertArrayEquals(samples.decoded().silence(middle), reopened.pcm(id), 0f)
        // A retired source reference does not own the fragments. Delete their new roots.
        reopened.deleteRecord(left)
        assertArrayEquals(samples.decoded().silence(middle).silence(first), reopened.pcm(id), 0f)
        reopened.deleteRecord(right)
        assertFalse(jvmAudioStore(dir, key).hasStoredPcm(id))
    }

    private fun replay(store: EncryptedAudioStore, record: String, text: String): FloatArray {
        val ledger = AudioLedger(store)
        val detail = ledger.renderDetails(mapOf(record to "对方 1：$text"), now = 3000,
            hasPlayableRecord = { _, r -> r == record }).getValue(record)
        val audio = detail.audio.getValue(0).audio
        assertNotNull(ledger.retainedUtterance(audio, 0) { _, r -> r == record })
        return store.joinAudio(store.pcm(audio.clipId), audio.startSample, audio.endSample, audio.continuation)
    }

    @Test fun anEarlyCleanupCannotAcknowledgeAFragmentThatStillPlays() = runBlocking {
        val dir = temp.newFolder()
        val store = split(dir)
        val ref = "cut-$left"
        val acks = mutableListOf<String>()
        syncExplicitCleanup({ op, body ->
            when (op) {
                "audio.sync" -> JSONObject().put("delete_conversations", JSONArray(listOf(ref, "unrelated")))
                "audio.sync.ack" -> {
                    val deleted = body.getJSONArray("deleted")
                    repeat(deleted.length()) { acks += deleted.getString(it) }
                    JSONObject().put("acknowledged", true)
                }
                else -> error(op)
            }
        }, receive = { time, _ -> assertNull(time); null }) { _, refs -> store.applyExplicitCleanup(null, refs) { "wire-$it" } }
        val reopened = jvmAudioStore(dir, key)
        assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, left, "纸船"), 0f)
        assertArrayEquals(samples.decoded().sliceArray(last), replay(reopened, right, "风车"), 0f)
        assertEquals(listOf("unrelated"), acks)
    }

    @Test fun deletingEitherFragmentPreservesOnlyTheOtherRecordingAndTheLastRemovalDropsTheFile() {
        for (removeLeft in listOf(true, false)) for (batch in listOf(false, true)) {
            val dir = temp.newFolder()
            val store = split(dir)
            val deleted = if (removeLeft) left else right
            val kept = if (removeLeft) right else left
            val audible = if (removeLeft) last else first
            val expected = samples.decoded().silence(middle).silence(if (removeLeft) first else last)
            fun remove(s: EncryptedAudioStore) {
                if (batch) s.deleteRecords(setOf(deleted)) { it == id } else s.deleteRecord(deleted)
            }
            fun verify(s: EncryptedAudioStore) {
                assertFalse(AudioLedger(s).prepare())
                assertEquals(listOf(kept), s.transcripts().map { it.getString("recordId") })
                assertTrue(AudioLedger(s).listConversations().single().audioAvailable)
                assertEquals(kept, s.clip(id)!!.getJSONArray("utterances").objects().single().getString("record"))
                assertArrayEquals(expected, s.pcm(id), 0f)
                assertArrayEquals(expected.sliceArray(audible), replay(s, kept, if (removeLeft) "风车" else "纸船"), 0f)
                assertFalse(s.indexText().contains(if (removeLeft) "纸船" else "风车"))
            }
            assertArrayEquals(samples.decoded().sliceArray(first), replay(store, left, "纸船"), 0f)
            remove(store)
            verify(store)
            val reopened = jvmAudioStore(dir, key)
            verify(reopened)
            remove(reopened)
            verify(reopened)
            reopened.deleteRecord(kept)
            val empty = jvmAudioStore(dir, key)
            assertTrue(empty.transcripts().isEmpty())
            assertNull(empty.clip(id))
            assertFalse(dir.list()!!.any { it.startsWith("$id.pcm.enc") })
        }
    }

    @Test fun aSharedBlockCanBothContinueAnEarlierRecordingAndOwnATailInTheNextOne() {
        for (removeLeft in listOf(true, false)) {
            val dir = temp.newFolder()
            split(dir, outgoing = true, incoming = true).deleteRecord(if (removeLeft) left else right) { it == id }
            val store = jvmAudioStore(dir, key)
            val prefix = 0 until unit
            val tailRemoved = following.decoded().silence(prefix)
            assertArrayEquals(if (removeLeft) following.decoded() else tailRemoved, store.pcm(next), 0f)
            if (removeLeft) assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(prefix),
                replay(store, right, "风车"), 0f)
            else assertArrayEquals(samples.decoded().sliceArray(first), replay(store, left, "纸船"), 0f)
            store.deleteRecord(if (removeLeft) right else left)
            val remaining = jvmAudioStore(dir, key)
            assertArrayEquals(tailRemoved, remaining.pcm(next), 0f)
            assertArrayEquals(following.decoded().sliceArray(2 * unit until 3 * unit), replay(remaining, "neighbor", "树叶"), 0f)
            assertArrayEquals(samples.decoded().silence(unit until samples.size), remaining.pcm(id), 0f)
            assertArrayEquals(FloatArray(2 * unit) { 8 / 32768f } + samples.decoded().sliceArray(prefix),
                replay(remaining, "prior", "开头"), 0f)
            remaining.deleteRecord("prior")
            assertFalse(remaining.exists(id))
            assertTrue(remaining.exists(next))
        }
    }

    @Test fun failureAfterScrubbingAndBlockedCheckpointCannotTurnARetryIntoWholeFileDeletion() {
        val dir = temp.newFolder()
        split(dir)
        val db = JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB))
        val failing = EncryptedAudioStore(dir, key, openIndex = { _, _, _ ->
            object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    if (right in change.removedTranscripts) throw IOException("Interrupted index update")
                    db.write(change)
                }
            }
        }, syncDirectory = {})
        assertThrows(IOException::class.java) { failing.deleteRecord(right) }
        val expected = samples.decoded().silence(middle).silence(last)
        val retry = jvmAudioStore(dir, key)
        assertArrayEquals(expected, retry.pcm(id), 0f)
        val index = retry.indexDbOrNull() as JsonFileAudioIndex
        index.checkpoints = false
        assertThrows(IllegalStateException::class.java) { retry.deleteRecord(right) { it == id } }
        index.checkpoints = true
        retry.deleteRecord(right) { it == id }
        val reopened = jvmAudioStore(dir, key)
        assertFalse(AudioLedger(reopened).prepare())
        assertNull(reopened.transcript(right))
        assertArrayEquals(expected, reopened.pcm(id), 0f)
        assertArrayEquals(expected.sliceArray(first), replay(reopened, left, "纸船"), 0f)
    }

    @Test fun aFailedIndexTransactionCannotBlockTheOtherFragmentOrResurrectACommittedOne() {
        for (first in listOf(left, right)) for (committed in listOf(false, true)) {
            val dir = temp.newFolder()
            split(dir)
            val db = JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB))
            val writes = mutableListOf<AudioIndexChange>()
            val store = EncryptedAudioStore(dir, key, syncDirectory = {}, openIndex = { _, _, _ ->
                object : AudioIndexDb by db {
                    override fun write(change: AudioIndexChange) {
                        writes += change
                        if (first in change.removedTranscripts && writes.count { first in it.removedTranscripts } == 1) {
                            if (committed) db.write(change)
                            throw IOException("Interrupted transaction")
                        }
                        db.write(change)
                    }
                }
            })
            val original = store.clip(id)!!
            assertThrows(IOException::class.java) { store.deleteRecord(first) }
            assertEquals(2, original.getJSONArray("utterances").length())
            assertEquals(setOf(id), writes.single().clips.keys)
            assertEquals(setOf(first), writes.single().removedTranscripts)
            val reopened = jvmAudioStore(dir, key)
            for (reader in listOf(store, reopened)) {
                assertEquals(!committed, reader.transcript(first) != null)
                assertEquals(if (committed) 1 else 2, reader.clip(id)!!.getJSONArray("utterances").length())
                assertFalse(AudioLedger(reader).prepare())
            }
            val other = if (first == left) right else left
            val retry = if (first == left) store else reopened
            retry.deleteRecord(other)
            retry.deleteRecord(first)
            val empty = jvmAudioStore(dir, key)
            assertTrue(empty.transcripts().isEmpty())
            assertFalse(empty.exists(id))
        }
    }

    private fun legacySplit(dir: File, source: EncryptedAudioStore = split(dir)) {
        val head = JSONObject(source.indexText())
        val clips = head.remove("clips") as JSONArray
        head.remove("speakers")
        for (clip in clips.objects()) source.writeLegacy(clip.audioClipId() + META, clip.toString().toByteArray())
        source.writeLegacyIndex(head.toString().toByteArray())
        assertTrue(File(dir, AUDIO_INDEX_DB).delete())
    }

    @Test fun interruptedLegacyRemovalDoesNotBlockTheOppositeFragmentOrItsOwnRetry() {
        for (migrate in listOf(false, true)) for (firstRecord in listOf(left, right)) {
            val dir = temp.newFolder()
            legacySplit(dir)
            val meta = File(dir, "$id$META")
            val old = meta.readBytes()
            val store = EncryptedAudioStore(dir, key, segmentIdle = { false }, syncDirectory = {
                if (!meta.readBytes().contentEquals(old)) throw IOException("Interrupted after the metadata rename")
            })
            assertThrows(IOException::class.java) { store.deleteRecord(firstRecord) }
            val other = if (firstRecord == left) right else left
            val reopened = jvmAudioStore(dir, key, segmentIdle = { migrate })
            assertNotNull(reopened.transcript(firstRecord))
            reopened.deleteRecord(other)
            assertNull(reopened.transcript(other))
            reopened.deleteRecord(firstRecord)
            val done = jvmAudioStore(dir, key, segmentIdle = { migrate })
            assertTrue(done.transcripts().isEmpty())
            assertFalse(done.hasStoredPcm(id))
        }
    }

    @Test fun interruptedLegacyRemovalOfUnpublishedSpeechAlsoRetriesTheConfirmation() {
        for (migrate in listOf(false, true)) {
            val dir = temp.newFolder()
            val source = split(dir, outgoing = true)
            val later = source.clip(next)!!
            later.getJSONArray("utterances").getJSONObject(0).apply { remove("record"); remove("done") }
            source.saveClip(later)
            source.erase(emptySet(), { false }, { it.getString("recordId") == "neighbor" })
            assertEquals(setOf(next), AudioLedger(source).confirmConversation("scene", setOf(next)))
            legacySplit(dir, source)
            val meta = File(dir, "$next$META")
            val old = meta.readBytes()
            val store = EncryptedAudioStore(dir, key, segmentIdle = { false }, syncDirectory = {
                if (!meta.readBytes().contentEquals(old)) throw IOException("Interrupted before removing confirmation")
            })
            assertThrows(IOException::class.java) { store.deleteConversationAudio("scene", setOf(next)) }
            val retried = jvmAudioStore(dir, key, segmentIdle = { migrate })
            assertTrue(AudioLedger(retried).listConversations().none { it.hasUntranscribedClips })
            assertTrue(retried.conversationDeletePending)
            retried.retryClear()
            val reopened = jvmAudioStore(dir, key, segmentIdle = { migrate })
            assertFalse(reopened.conversationDeletePending)
            assertFalse(AudioLedger(reopened).isClipConfirmed(reopened.clip(next)!!))
            assertArrayEquals(following.decoded().silence(unit until following.size), reopened.pcm(next), 0f)
            assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
                replay(reopened, right, "风车"), 0f)
        }
    }

    @Test fun legacyDeletionCannotReportSuccessWhileAStaleBackupCanUndoTheWrite() {
        for (name in listOf("$id$META", "index.enc")) for (migrate in listOf(true, false)) {
            val dir = temp.newFolder()
            legacySplit(dir)
            val store = jvmAudioStore(dir, key, segmentIdle = { false })
            assertFalse(store.usesIndexDb())
            // An earlier version would win the next AtomicFile read even if the new base file looks right.
            val backup = File(dir, name).copyTo(File(dir, "$name.bak"))
            // Modern AtomicFile consumes .bak in startWrite. A writer that leaves it behind must report failure.
            val failure = runCatching { store.deleteRecord(left) }.exceptionOrNull()
            if (backup.exists()) {
                assertTrue(failure is IllegalStateException)
                assertEquals("Audio index replacement incomplete", failure?.message)
            } else assertNull(failure)
            val retry = jvmAudioStore(dir, key, segmentIdle = { migrate })
            assertEquals(migrate, retry.usesIndexDb())
            assertFalse(AudioLedger(retry).prepare())
            assertEquals(failure != null, retry.transcript(left) != null)
            retry.deleteRecord(left)
            val reopened = jvmAudioStore(dir, key, segmentIdle = { migrate })
            assertFalse(AudioLedger(reopened).prepare())
            assertNull(reopened.transcript(left))
            assertArrayEquals(samples.decoded().sliceArray(last), replay(reopened, right, "风车"), 0f)
        }
    }

    @Test fun legacyDeletionMustSyncTheRewrittenMetadataBeforeTheHeadAndTheHeadBeforeSuccess() {
        val dir = temp.newFolder()
        legacySplit(dir)
        val meta = File(dir, "$id$META")
        val head = File(dir, "index.enc")
        val oldMeta = meta.readBytes()
        val oldHead = head.readBytes()
        val order = mutableListOf<String>()
        val store = EncryptedAudioStore(dir, key, segmentIdle = { false }, syncDirectory = {
            if (!meta.readBytes().contentEquals(oldMeta)) {
                val stage = if (head.readBytes().contentEquals(oldHead)) "metadata" else "head"
                order += stage
                if (order.count { it == stage } == 1) throw IOException("Interrupted $stage sync")
            }
        })
        assertThrows(IOException::class.java) { store.deleteRecord(left) }
        assertEquals(listOf("metadata"), order)
        assertNotNull(store.transcript(left))
        assertThrows(IOException::class.java) { store.deleteRecord(left) }
        assertEquals(listOf("metadata", "metadata", "head"), order)
        store.deleteRecord(left)
        assertEquals(2, order.count { it == "head" })
        assertNull(store.transcript(left))
        assertArrayEquals(samples.decoded().sliceArray(last), replay(store, right, "风车"), 0f)
    }

    @Test fun aWholeClipRefCannotDeleteAFreshFragmentAndABatchRetainsOnlyAnUnselectedTail() {
        for (removeLeft in listOf(true, false)) {
            val dir = temp.newFolder()
            val store = split(dir, outgoing = true)
            store.deleteRecord(root) { it == id }
            assertArrayEquals(samples.decoded().silence(middle), store.pcm(id), 0f)
            assertArrayEquals(following.decoded(), store.pcm(next), 0f)
            val removed = setOf("neighbor", if (removeLeft) left else right)
            store.deleteRecords(removed) { it == id || it == next }
            val reopened = jvmAudioStore(dir, key)
            assertEquals(removeLeft, reopened.exists(next))
            if (removeLeft) {
                assertArrayEquals(following.decoded().silence(unit until following.size), reopened.pcm(next), 0f)
                assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
                    replay(reopened, right, "风车"), 0f)
            } else assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, left, "纸船"), 0f)
            reopened.deleteRecords(setOf(left, right)) { it == id }
            assertTrue(jvmAudioStore(dir, key).clips().isEmpty())
            assertFalse(dir.list()!!.any { it.contains(".pcm.enc") })
        }
    }

    @Test fun repeatedAudioSyncCannotEraseThePreviousRecordsPublishedTail() {
        for (alreadyDeleted in listOf(true, false)) {
            val dir = temp.newFolder()
            val store = split(dir, outgoing = true)
            if (alreadyDeleted) store.deleteRecord("neighbor") { it == next }
            repeat(2) {
                jvmAudioStore(dir, key).applyExplicitCleanup(null, setOf("wire-$next")) { "wire-$it" }
                val reopened = jvmAudioStore(dir, key)
                assertNull(reopened.transcript("neighbor"))
                assertArrayEquals(following.decoded().silence(unit until following.size), reopened.pcm(next), 0f)
                assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
                    replay(reopened, right, "风车"), 0f)
            }
            jvmAudioStore(dir, key).deleteRecord(right)
            assertFalse(jvmAudioStore(dir, key).hasStoredPcm(next))
        }
    }

    @Test fun droppingUnpublishedSpeechCannotEraseAPublishedSentenceFromThePreviousBlock() {
        val dir = temp.newFolder()
        val store = split(dir, outgoing = true)
        val later = store.clip(next)!!
        later.getJSONArray("utterances").getJSONObject(0).apply { remove("record"); remove("done") }
        store.saveClip(later)
        store.erase(emptySet(), { false }, { it.getString("recordId") == "neighbor" })

        val pending = jvmAudioStore(dir, key)
        assertEquals(DeleteConversationAudioResult.DELETED, pending.deleteConversationAudio("scene", setOf(next)))
        val reopened = jvmAudioStore(dir, key)
        assertArrayEquals(following.decoded().silence(unit until following.size), reopened.pcm(next), 0f)
        assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
            replay(reopened, right, "风车"), 0f)
        // Only the previous sentence's prefix remains. The discarded suffix was never published.
        assertEquals(DeleteConversationAudioResult.CHANGED, reopened.deleteConversationAudio("scene", setOf(next)))
        reopened.deleteRecord(right)
        assertFalse(jvmAudioStore(dir, key).hasStoredPcm(next))
    }

    @Test fun aRetiredSourceRefCannotEraseTheReplacementFragmentsDuringAudioSync() {
        val dir = temp.newFolder()
        split(dir, outgoing = true).applyExplicitCleanup(null, setOf("wire-$id")) { "wire-$it" }
        val reopened = jvmAudioStore(dir, key)
        assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, left, "纸船"), 0f)
        assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
            replay(reopened, right, "风车"), 0f)
        reopened.applyExplicitCleanup(null, setOf("scene")) { "wire-$it" }
        assertTrue(jvmAudioStore(dir, key).transcripts().isEmpty())
        assertFalse(dir.list()!!.any { it.contains(".pcm.enc") })
    }

    @Test fun aTimeBoundaryInASharedBlockKeepsEarlierSpeechAndClearsUnlabelledSamples() {
        for (from in listOf(2030L, 2080L, 2100L)) {
            val dir = temp.newFolder()
            split(dir, outgoing = true, incoming = true)
            repeat(2) {
                assertTrue(jvmAudioStore(dir, key).deleteBetween(from, from + 900_000))
                val reopened = jvmAudioStore(dir, key)
                assertEquals(setOf("prior", left), reopened.transcripts().map { it.getString("recordId") }.toSet())
                assertArrayEquals(FloatArray(2 * unit) { 8 / 32768f } + samples.decoded().sliceArray(0 until unit),
                    replay(reopened, "prior", "开头"), 0f)
                assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, left, "纸船"), 0f)
                val offset = ((from - 2000) * SAMPLE_RATE / 1000).toInt()
                assertArrayEquals(samples.decoded().silence(middle).silence(last).silence(offset until samples.size),
                    reopened.pcm(id), 0f)
                assertFalse(reopened.hasStoredPcm(next))
            }
        }
    }

    @Test fun aTimeBoundaryAfterThePrefixKeepsOnlyTheEarlierPublishedTail() {
        val dir = temp.newFolder()
        val store = split(dir, outgoing = true)
        assertTrue(store.deleteBetween(2130, 2130 + 900_000L))
        val reopened = jvmAudioStore(dir, key)
        assertNull(reopened.transcript("neighbor"))
        assertArrayEquals(following.decoded().silence(unit until following.size), reopened.pcm(next), 0f)
        assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
            replay(reopened, right, "风车"), 0f)
    }

    @Test fun aPublicationSelectedByHistoryIsErasedEvenWhenItsSpeechEndsBeforeTheWindow() {
        val dir = temp.newFolder()
        val store = split(dir, outgoing = true)
        val later = store.clip(next)!!
        val row = later.getJSONArray("utterances").getJSONObject(0)
        val publication = audioPublication(later, listOf(JSONObject(row.toString()).put("text", "树叶")),
            java.time.ZoneOffset.UTC) { "对方" }!!
        val from = store.transcript("neighbor")!!.getLong("end") + 1
        assertTrue(from < publication.end)
        assertTrue(store.deleteBetween(from, from + 900_000, setOf("neighbor")))
        val retry = jvmAudioStore(dir, key)
        assertTrue(retry.deleteBetween(from, from + 900_000, emptySet()))
        val reopened = jvmAudioStore(dir, key)
        assertNull(reopened.transcript("neighbor"))
        assertArrayEquals(following.decoded().silence(unit until following.size), reopened.pcm(next), 0f)
        assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
            replay(reopened, right, "风车"), 0f)
    }

    @Test fun selectingOnlyAnOutgoingTailKeepsTheUnrelatedIncomingTailInTheMiddleBlock() {
        val dir = temp.newFolder()
        val store = split(dir, outgoing = true, incoming = true)
        store.deleteRecord(left)
        // The last sentence in the middle block reaches the next block. Its first samples belong to "prior".
        repeat(2) {
            assertTrue(jvmAudioStore(dir, key).deleteBetween(2120, 2121))
            val reopened = jvmAudioStore(dir, key)
            assertNull(reopened.transcript(right))
            assertArrayEquals(FloatArray(2 * unit) { 8 / 32768f } + samples.decoded().sliceArray(0 until unit),
                replay(reopened, "prior", "开头"), 0f)
            assertArrayEquals(following.decoded().silence(0 until unit), reopened.pcm(next), 0f)
            assertArrayEquals(following.decoded().sliceArray(2 * unit until 3 * unit),
                replay(reopened, "neighbor", "树叶"), 0f)
        }
    }

    @Test fun aPreviouslyRemovedTailDoesNotKeepAnEmptyFileAfterTheNeighborIsDeleted() {
        val dir = temp.newFolder()
        split(dir, outgoing = true).deleteRecord(right)
        jvmAudioStore(dir, key).deleteRecord("neighbor")
        val reopened = jvmAudioStore(dir, key)
        assertFalse(reopened.exists(next))
        assertNull(reopened.clip(next))
        assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, left, "纸船"), 0f)
    }

    @Test fun missingSharedMetadataDoesNotAuthorizeDeletingTheWholeRecording() {
        val dir = temp.newFolder()
        val db = split(dir).indexDbOrNull()!!
        val metadata = db.clips(listOf(id)).getValue(id)
        db.write(AudioIndexChange().apply { removedClips += id })
        val damaged = jvmAudioStore(dir, key)
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecord(left) }
        assertArrayEquals(samples.decoded().silence(middle), damaged.pcm(id), 0f)
        assertEquals(2, damaged.transcripts().size)
        db.write(AudioIndexChange().apply { clip(metadata) })
        val retry = jvmAudioStore(dir, key)
        retry.deleteRecord(left)
        assertArrayEquals(samples.decoded().sliceArray(last), replay(retry, right, "风车"), 0f)
    }

    private fun withVaultLinks(dir: File, unlinked: String? = null) = EncryptedAudioStore(dir, key,
        openIndex = { file, _, _ -> JsonFileAudioIndex(file) }, syncDirectory = {},
        readFragmentClips = { listOf(left, right).associateWith { record -> id.takeUnless { record == unlinked } } })

    private fun forgetFragmentRows(dir: File, lost: String) {
        val source = split(dir, outgoing = true)
        val owner = source.clip(id)!!
        owner.getJSONArray("utterances").remove(if (lost == left) 0 else 1)
        source.saveClip(owner)
        source.indexDbOrNull()!!.write(AudioIndexChange().apply { removedTranscripts += lost })
    }

    @Test fun aCutMarkerWithoutTheFragmentsRowsIsNotEvidenceOfErasure() {
        for (lost in listOf(left, right)) for (selected in listOf(left, right)) {
            val dir = temp.newFolder()
            forgetFragmentRows(dir, lost)
            for (unlinked in listOf(null, selected)) {
                val damaged = withVaultLinks(dir, unlinked)
                assertTrue(damaged.hasUnknownRecordingRange(setOf(selected)) { false })
                assertThrows(UnknownAudioRange::class.java) { damaged.deleteRecords(setOf(selected)) { false } }
                assertArrayEquals(samples.decoded().silence(middle), damaged.pcm(id), 0f)
                assertArrayEquals(following.decoded(), damaged.pcm(next), 0f)
                assertNotNull(damaged.transcript(if (lost == left) right else left))
            }
        }
    }

    @Test fun aStaleOwnerInTheIndexCannotProveItsPrefixWasErased() {
        val dir = temp.newFolder()
        forgetFragmentRows(dir, right)
        assertTrue(dir.resolve("$id.pcm.enc").delete())
        for (unlinked in listOf(null, right)) {
            val damaged = withVaultLinks(dir, unlinked)
            assertNotNull(damaged.clip(id))
            assertThrows(UnknownAudioRange::class.java) { damaged.deleteRecords(setOf(right)) { false } }
            assertArrayEquals(following.decoded(), damaged.pcm(next), 0f)
        }
    }

    @Test fun deletingTheTailOwnerWithAMissingCursorIsARangeFailure() {
        val dir = temp.newFolder()
        val original = split(dir, outgoing = true)
        val tail = original.clip(next)!!
        assertFalse(original.hasUnknownRecordingRange(setOf(right)) { false })
        tail.remove("previousAudio")
        original.saveClip(tail)
        val damaged = withVaultLinks(dir)
        assertTrue(damaged.hasUnknownRecordingRange(setOf(right)) { false })
        assertThrows(UnknownAudioRange::class.java) { damaged.deleteRecords(setOf(right)) { false } }
        assertArrayEquals(samples.decoded().silence(middle), damaged.pcm(id), 0f)
        assertArrayEquals(following.decoded(), damaged.pcm(next), 0f)
    }

    @Test fun theTimeWindowCanRetryItsCheckpointWithoutDroppingTheEarlierFragment() {
        val dir = temp.newFolder()
        split(dir)
        val store = withVaultLinks(dir)
        val index = store.indexDbOrNull() as JsonFileAudioIndex
        index.checkpoints = false
        assertThrows(IllegalStateException::class.java) { store.deleteBetween(2090, 2120, setOf(right)) }
        assertNull(store.transcript(right))
        index.checkpoints = true
        assertTrue(store.deleteBetween(2090, 2120, setOf(right)))
        assertArrayEquals(samples.decoded().silence(middle).silence(last), store.pcm(id), 0f)
        assertNotNull(store.transcript(left))
    }

    @Test fun anInterruptedAcknowledgmentCanReplayAfterScrubbingEvenWithAnIncomingPrefix() {
        for (cut in listOf(setOf(left), setOf(right), setOf(left, right))) {
            val dir = temp.newFolder()
            split(dir, outgoing = true, incoming = true)
            repeat(2) {
                val reopened = withVaultLinks(dir, unlinked = if (it == 0) null else cut.first())
                reopened.deleteRecords(cut) { false }
                val expected = samples.decoded().silence(middle)
                if (cut.size == 2) expected.silence(unit..samples.lastIndex)
                else expected.silence(if (left in cut) first else last)
                assertArrayEquals(expected, reopened.pcm(id), 0f)
                val tail = following.decoded()
                if (right in cut) tail.silence(0 until unit)
                assertArrayEquals(tail, reopened.pcm(next), 0f)
                for (deleted in cut) {
                    assertNull(reopened.transcript(deleted))
                    assertFalse(reopened.indexText().contains(deleted))
                }
            }
        }
    }

    @Test fun aLostIndexCannotAcknowledgeALinkedFragmentOrFinishItsQueuedErasure() {
        val dir = temp.newFolder()
        val source = split(dir, outgoing = true)
        val index = dir.resolve(AUDIO_INDEX_DB)
        source.indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        val saved = index.readBytes()
        assertTrue(index.delete())
        val damaged = withVaultLinks(dir)
        assertTrue(damaged.clips().isEmpty() && damaged.transcripts().isEmpty())
        assertTrue(damaged.hasStoredPcm(id))
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecord(left) }
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecords(setOf(right)) { false } }
        assertArrayEquals(samples.decoded().silence(middle), damaged.pcm(id), 0f)
        assertArrayEquals(following.decoded(), damaged.pcm(next), 0f)
        damaged.indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        index.writeBytes(saved)
        repeat(2) { withVaultLinks(dir).deleteRecord(left) }
        val restored = withVaultLinks(dir)
        assertArrayEquals(samples.decoded().silence(middle).silence(first), restored.pcm(id), 0f)
        assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
            replay(restored, right, "风车"), 0f)
    }

    @Test fun aLostIndexCannotUseTheCutFileTimeToRemoveEitherSibling() {
        val dir = temp.newFolder()
        split(dir).indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        val pcm = dir.resolve("$id.pcm.enc")
        val modified = 90_000L
        assertTrue(pcm.setLastModified(modified))
        val before = pcm.readBytes()
        assertTrue(dir.resolve(AUDIO_INDEX_DB).delete())
        val store = withVaultLinks(dir)
        assertThrows(IllegalStateException::class.java) { store.deleteBetween(modified, modified + 1) }
        assertArrayEquals(before, pcm.readBytes())
        assertTrue(store.deleteBetween(modified + 1, modified + 2))
        assertArrayEquals(before, pcm.readBytes())
    }

    @Test fun historyStillIdentifiesAnUnindexedFragmentOutsideTheFileTimeUntilPcmExpires() {
        val dir = temp.newFolder()
        split(dir).indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        val file = dir.resolve("$id.pcm.enc")
        assertTrue(file.setLastModified(90_000L))
        assertTrue(dir.resolve(AUDIO_INDEX_DB).delete())
        val damaged = withVaultLinks(dir)
        assertThrows(IllegalStateException::class.java) { damaged.deleteBetween(2080, 2120, setOf(right)) }
        assertArrayEquals(samples.decoded().silence(middle), damaged.pcm(id), 0f)
        damaged.deleteRecord("unrelated")
        damaged.prune(0, 90_001L + 86_400_000L)
        damaged.sweep()
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecords(setOf(left)) { false } }
        damaged.prune(1, 90_001L + 86_400_000L)
        damaged.sweep()
        damaged.deleteRecords(setOf(left)) { false }
        assertFalse(file.exists())
        val expired = withVaultLinks(dir)
        expired.deleteRecord(left)
        assertTrue(expired.deleteBetween(2080, 2120, setOf(right)))
    }

    @Test fun anExpiredOriginDoesNotProveItsUnindexedContinuationWasErased() {
        val dir = temp.newFolder()
        val source = split(dir, outgoing = true)
        source.prune(1, 2120L + 86_400_000L)
        assertFalse(source.hasStoredPcm(id))
        val index = dir.resolve(AUDIO_INDEX_DB)
        source.indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        val saved = index.readBytes()
        assertTrue(index.delete())
        val damaged = withVaultLinks(dir)
        assertTrue(damaged.transcripts().isEmpty() && damaged.clips().isEmpty())
        val file = dir.resolve("$next.pcm.enc")
        val bytes = file.readBytes()
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecord(right) }
        assertThrows(IllegalStateException::class.java) { damaged.deleteRecords(setOf(right)) { false } }
        assertThrows(IllegalStateException::class.java) { damaged.deleteBetween(2090, 2100, setOf(right)) }
        assertThrows(IllegalStateException::class.java) { damaged.deleteBetween(file.lastModified(), file.lastModified() + 1) }
        assertArrayEquals(bytes, file.readBytes())
        damaged.indexDbOrNull()!!.use { assertTrue(it.checkpoint()) }
        index.writeBytes(saved)
        repeat(2) { withVaultLinks(dir).deleteRecord(right) }
        val restored = withVaultLinks(dir)
        assertArrayEquals(following.decoded().silence(0 until unit), restored.pcm(next), 0f)
        assertNotNull(restored.transcript("neighbor"))
    }

    @Test fun anExpiredFragmentWithALiveUnattributedTailStillNeedsItsTranscript() =
        checkUnclaimedTail(legacyQueue = false)

    @Test fun legacyQueueWithMissingOwnerCannotConfirmUnclaimedContinuation() =
        checkUnclaimedTail(legacyQueue = true)

    private fun checkUnclaimedTail(legacyQueue: Boolean) {
        val dir = temp.newFolder()
        val source = split(dir, outgoing = true)
        source.prune(1, 2120L + 86_400_000L)
        val db = source.indexDbOrNull()!!
        val saved = db.transcripts(listOf(right)).getValue(right)
        db.write(AudioIndexChange().apply { removedTranscripts += right })
        // Old activity queues can outlive both the source link and the transcript.
        fun reopen() = withVaultLinks(dir, unlinked = right.takeIf { legacyQueue })
        val damaged = reopen()
        assertFalse(damaged.hasStoredPcm(id))
        assertArrayEquals(following.decoded(), damaged.pcm(next), 0f)
        assertThrows(UnknownAudioRange::class.java) { damaged.deleteRecords(setOf(right)) { false } }
        assertThrows(UnknownAudioRange::class.java) { damaged.deleteRecord(right) }
        assertThrows(UnknownAudioRange::class.java) { damaged.deleteBetween(2090, 2100, setOf(right)) }
        assertArrayEquals(following.decoded(), damaged.pcm(next), 0f)
        db.write(AudioIndexChange().apply { transcript(saved) })
        repeat(2) { reopen().deleteRecords(setOf(right)) { false } }
        val restored = withVaultLinks(dir)
        assertArrayEquals(following.decoded().silence(0 until unit), restored.pcm(next), 0f)
        assertNotNull(restored.transcript("neighbor"))
    }

    @Test fun legacyQueueDoesNotBlockAContinuationClaimedByAnotherTranscript() {
        val dir = temp.newFolder()
        val source = split(dir, outgoing = true)
        source.prune(1, 2120L + 86_400_000L)
        source.indexDbOrNull()!!.write(AudioIndexChange().apply { removedTranscripts += left })
        repeat(2) { withVaultLinks(dir, unlinked = left).deleteRecords(setOf(left)) { false } }
        val restored = withVaultLinks(dir)
        assertArrayEquals(following.decoded(), restored.pcm(next), 0f)
        assertNotNull(restored.transcript(right))
        assertNotNull(restored.transcript("neighbor"))
    }

    @Test fun missingOwnerMetadataDoesNotInvalidateAPublishedTail() {
        for (dropIndex in listOf(true, false)) {
            val dir = temp.newFolder()
            val source = split(dir, incoming = true)
            val db = source.indexDbOrNull()!!
            val metadata = db.clips(listOf(previous)).getValue(previous)
            if (dropIndex) db.write(AudioIndexChange().apply { removedClips += previous }) else {
                val owner = source.clip(previous)!!
                owner.getJSONArray("utterances").remove(0)
                source.saveClip(owner)
            }
            repeat(2) { jvmAudioStore(dir, key).deleteRecords(setOf(left, right)) { false } }
            db.write(AudioIndexChange().apply { clip(metadata) })
            val reopened = jvmAudioStore(dir, key)
            assertArrayEquals(FloatArray(2 * unit) { 8 / 32768f } + samples.decoded().sliceArray(0 until unit),
                replay(reopened, "prior", "开头"), 0f)
            assertArrayEquals(samples.decoded().silence(unit until samples.size), reopened.pcm(id), 0f)
        }
    }

    @Test fun aPeriodWithIncompleteFragmentMetadataCannotEraseASiblingOrAcknowledgeLiveSpeech() {
        for (dropIndex in listOf(true, false)) {
            val dir = temp.newFolder()
            val source = split(dir, outgoing = true)
            val db = source.indexDbOrNull()!!
            val metadata = db.clips(listOf(id)).getValue(id)
            if (dropIndex) db.write(AudioIndexChange().apply { removedClips += id }) else {
                val owner = source.clip(id)!!
                owner.getJSONArray("utterances").remove(0)
                source.saveClip(owner)
            }
            val damaged = jvmAudioStore(dir, key)
            assertThrows(IllegalStateException::class.java) { damaged.deleteBetween(2080, 2121) }
            assertArrayEquals(samples.decoded().silence(middle), damaged.pcm(id), 0f)
            assertArrayEquals(following.decoded(), damaged.pcm(next), 0f)
            assertNotNull(damaged.transcript(right))
            db.write(AudioIndexChange().apply { clip(metadata) })
            val retry = jvmAudioStore(dir, key)
            assertTrue(retry.deleteBetween(2080, 2121))
            assertArrayEquals(samples.decoded().sliceArray(first), replay(retry, left, "纸船"), 0f)
            assertNull(retry.transcript(right))
        }
    }

    @Test fun expiredPcmDoesNotBlockRemovalOfJustOneFragmentTranscript() {
        val dir = temp.newFolder()
        val store = split(dir)
        store.prune(1, 200_000_000L)
        assertFalse(store.exists(id))
        store.deleteRecord(right)
        val reopened = jvmAudioStore(dir, key)
        assertEquals(listOf(left), reopened.transcripts().map { it.getString("recordId") })
        assertTrue(reopened.clips().isEmpty())
    }

    @Test fun inconsistentSampleEvidenceCannotTouchTheNeighborOrBeAcknowledged() {
        for (damage in listOf("prefix", "overlap", "truncated", "absent", "missing cursor", "wrong cursor")) {
            val dir = temp.newFolder()
            val store = split(dir, outgoing = true)
            if (damage == "prefix" || damage.endsWith("cursor")) {
                val successor = store.clip(next)!!
                if (damage == "missing cursor") successor.remove("previousAudio")
                else successor.put("previousAudio", AudioContinuation(id, unit + 1).json())
                store.saveClip(successor)
            } else {
                val owner = store.clip(id)!!
                val rows = owner.getJSONArray("utterances")
                when (damage) {
                    "overlap" -> rows.getJSONObject(0).put("length", last.first - first.first + 1)
                    "truncated" -> rows.getJSONObject(0).put("length", 1)
                    "absent" -> rows.remove(0)
                }
                store.saveClip(owner)
            }
            val reopened = jvmAudioStore(dir, key)
            val selected = when {
                damage == "prefix" -> right
                damage.endsWith("cursor") -> "neighbor"
                else -> left
            }
            assertThrows(damage, IllegalStateException::class.java) { reopened.deleteRecord(selected) }
            assertArrayEquals(samples.decoded().silence(middle), reopened.pcm(id), 0f)
            assertArrayEquals(following.decoded(), reopened.pcm(next), 0f)
            assertNotNull(reopened.transcript(selected))
        }
    }

    @Test fun interruptedTailScrubStopsBufferedPlaybackAndCanResumeAfterReopening() {
        val dir = temp.newFolder()
        split(dir, outgoing = true, incoming = true)
        val stopped = mutableListOf<String>()
        val store = jvmAudioStore(dir, key, beforeRemoveClip = { clip ->
            stopped += clip
            if (clip == id) throw IOException("Interrupted before rewriting the owner")
        })
        assertThrows(IOException::class.java) { store.deleteRecord(right) }
        assertEquals(listOf(next, id), stopped)
        val retry = jvmAudioStore(dir, key)
        assertArrayEquals(samples.decoded().silence(middle), retry.pcm(id), 0f)
        assertArrayEquals(following.decoded().silence(0 until unit), retry.pcm(next), 0f)
        assertNotNull(retry.transcript(right))
        retry.deleteRecord(right) { it == id }
        val reopened = jvmAudioStore(dir, key)
        assertNull(reopened.transcript(right))
        assertArrayEquals(samples.decoded().silence(middle).silence(last), reopened.pcm(id), 0f)
        assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, left, "纸船"), 0f)
    }

    @Test fun aFailedDirectorySyncKeepsTheRowsForARetry() {
        val dir = temp.newFolder()
        split(dir)
        val store = EncryptedAudioStore(dir, key, openIndex = { file, _, _ -> JsonFileAudioIndex(file) },
            syncDirectory = { throw IOException("Interrupted directory sync") })
        assertThrows(IOException::class.java) { store.deleteRecord(left) }
        val retry = jvmAudioStore(dir, key)
        assertEquals(2, retry.clip(id)!!.getJSONArray("utterances").length())
        assertNotNull(retry.transcript(left))
        val expected = samples.decoded().silence(middle).silence(first)
        assertArrayEquals(expected, retry.pcm(id), 0f)
        retry.deleteRecord(left)
        val reopened = jvmAudioStore(dir, key)
        assertNull(reopened.transcript(left))
        assertArrayEquals(expected, reopened.pcm(id), 0f)
        assertArrayEquals(expected.sliceArray(last), replay(reopened, right, "风车"), 0f)
    }

    @Test fun anInterruptedReplacementDoesNotConsumeTheLastGoodCopyOrTheDeletionRequest() {
        val dir = temp.newFolder()
        val store = split(dir)
        val file = File(dir, "$id.pcm.enc")
        val original = file.readBytes()
        val stage = File(file.path + ".new")
        assertTrue(stage.mkdir())
        // Android's AtomicFile.openRead removes an empty .new directory while reading the good copy.
        val blocker = File(stage, "blocked")
        assertTrue(blocker.createNewFile())
        assertThrows(IllegalStateException::class.java) { store.deleteRecord(left) }
        assertArrayEquals(original, file.readBytes())
        assertTrue(blocker.delete())
        assertTrue(stage.delete())
        stage.writeBytes(byteArrayOf(1, 2, 3))
        val retry = jvmAudioStore(dir, key)
        assertNotNull(retry.transcript(left))
        retry.deleteRecord(left)
        val reopened = jvmAudioStore(dir, key)
        assertNull(reopened.transcript(left))
        assertArrayEquals(samples.decoded().silence(middle).silence(first), reopened.pcm(id), 0f)
        assertArrayEquals(samples.decoded().sliceArray(last), replay(reopened, right, "风车"), 0f)
        assertFalse(stage.exists())
        assertFalse(File(file.path + ".bak").exists())
    }

    @Test fun aPunctuationOnlyContinuationNeverWithdrawsThePreviousPublishedSentence() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        store.addConversation(JSONObject().put("id", "scene").put("labels", JSONObject().put("v", 1)))
        store.add(samples, 2000L, captureRun = "run", id = id)
        store.add(following, 2120L, captureRun = "run", id = next)
        val lines = listOf(row(first, "纸船"), row(last, "。").put("nextAudio", AudioContinuation(next, unit).json()))
        val clip = store.clip(id)!!.put("analyzed", true).put("conversation", "scene").put("utterances", JSONArray(lines))
        val successor = store.clip(next)!!.put("previousAudio", AudioContinuation(id, unit).json())
        val publication = audioPublication(clip, lines, java.time.ZoneOffset.UTC) { "对方" }!!
        assertEquals(2120L, publication.end)
        AudioLedger(store).persistTranscript(clip, root)
        lines.forEach { it.remove("text"); it.put("record", root).put("done", true) }
        store.save(clip, successor)
        repeat(2) {
            assertTrue(jvmAudioStore(dir, key).deleteBetween(publication.end, 3000))
            val reopened = jvmAudioStore(dir, key)
            assertNotNull(reopened.transcript(root))
            assertArrayEquals(samples.decoded(), reopened.pcm(id), 0f)
            assertFalse(reopened.hasStoredPcm(next))
            assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, root, "纸船"), 0f)
        }
    }

    @Test fun temporarilyUnreadableOwnerStillKeepsItsTailAcrossWorkerDrains() {
        val dir = temp.newFolder()
        val store = split(dir, outgoing = true)
        val original = File(dir, "$id.pcm.enc")
        val backup = original.copyTo(File(original.path + ".bak"))
        assertTrue(store.hasStoredPcm(id))
        assertFalse(store.exists(id))
        store.deleteRecord("neighbor")
        val kept = following.decoded().silence(unit until following.size)
        assertArrayEquals(kept, store.pcm(next), 0f)
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = error("No speech to analyze")
            override fun transcribe(samples: FloatArray) = error("No text to publish")
        }
        repeat(2) {
            val reopened = jvmAudioStore(dir, key)
            AudioProcessor(reopened, Any(), speech).drain({ true }) { error("Unexpected publication") }
            assertTrue(reopened.hasStoredPcm(next))
            assertArrayEquals(kept, reopened.pcm(next), 0f)
        }
        assertTrue(backup.delete())
        val restored = jvmAudioStore(dir, key)
        assertNull(restored.transcript("neighbor"))
        assertArrayEquals(samples.decoded().sliceArray(last) + following.decoded().sliceArray(0 until unit),
            replay(restored, right, "风车"), 0f)
    }

    @Test fun anOlderAuthenticBackupCannotUndoAFragmentDeletion() {
        val dir = temp.newFolder()
        val store = split(dir)
        val file = File(dir, "$id.pcm.enc")
        val stale = file.readBytes()
        store.deleteRecord(left)
        assertArrayEquals(samples.decoded().silence(middle).silence(first), store.pcm(id), 0f)
        val scrubbed = file.readBytes()
        val backup = File(file.path + ".bak").apply { writeBytes(stale) }
        val both = jvmAudioStore(dir, key)
        assertFalse(both.exists(id))
        assertThrows(IllegalStateException::class.java) { both.pcm(id) }
        assertArrayEquals(scrubbed, file.readBytes())
        assertArrayEquals(stale, backup.readBytes())
        assertTrue(file.delete())
        val reopened = jvmAudioStore(dir, key)
        reopened.reconcileFiles()
        assertFalse(reopened.exists(id))
        assertThrows(IllegalStateException::class.java) { reopened.pcm(id) }
        assertThrows(IllegalStateException::class.java) { reopened.backupPcm(id, samples.size) }
        assertNull(reopened.transcript(left))
        assertTrue(backup.exists())
        assertFalse(file.exists())
        reopened.deleteRecord(right)
        assertFalse(backup.exists())
    }

    @Test fun aBackupOfTheSuccessorCannotBringBackAScrubbedPrefix() {
        val dir = temp.newFolder()
        val store = split(dir, outgoing = true)
        val successor = File(dir, "$next.pcm.enc")
        val stale = successor.readBytes()
        store.deleteRecord(right)
        assertTrue(successor.delete())
        File(successor.path + ".bak").writeBytes(stale)
        val reopened = jvmAudioStore(dir, key)
        assertFalse(reopened.exists(next))
        assertThrows(IllegalStateException::class.java) { reopened.pcm(next) }
        assertArrayEquals(samples.decoded().sliceArray(first), replay(reopened, left, "纸船"), 0f)
    }
}
