package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.backup.CloudFailure
import top.jinso.tacit.backup.CloudIssue
import top.jinso.tacit.backup.PhoneBackup
import top.jinso.tacit.backup.PhonePoint
import top.jinso.tacit.backup.PhoneRecordings
import top.jinso.tacit.backup.PhoneScope
import top.jinso.tacit.backup.PhoneStorage
import top.jinso.tacit.backup.RemoteBytes
import top.jinso.tacit.backup.hexText
import top.jinso.tacit.backup.newPhoneBackupKey
import top.jinso.tacit.backup.sha256
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.ZipInputStream
import javax.crypto.spec.SecretKeySpec

class QuietReplayStorageTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 19 }, "AES") }
    private fun open(folder: File = temp.root) = jvmAudioStore(folder, key)
    private val at = 1_800_000_000_000L
    private val daily = "daily"
    private val voice = SAMPLE_RATE until 2 * SAMPLE_RATE
    private val quiet = 33_600 until 36_800
    private val raw = ShortArray(3 * SAMPLE_RATE) { ((it * 19 + 9) % 32_000 - 16_000).toShort() }
    private val expected = raw.copyOf().apply { fill(0, quiet.first, quiet.last + 1) }
    private val reply = raw.copyOfRange(quiet.first, quiet.last + 1)

    private fun ShortArray.bytes() = ByteBuffer.allocate(size * 2).order(ByteOrder.LITTLE_ENDIAN)
        .also { it.asShortBuffer().put(this) }.array()

    private fun EncryptedAudioStore.addDaily(time: Long = at, data: ShortArray = raw) =
        add(data, time, captureRun = "capture", dailySession = daily, firstFrame = 40_000L)

    private fun process(disk: AudioStore, withVoice: Boolean = true, detect: Boolean = true, record: String? = null) {
        val fake = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = if (withVoice) listOf(VoiceSegment(voice.first,
                pcm.copyOfRange(voice.first, voice.last + 1), floatArrayOf(1f, 0f))) else emptyList()
            override fun quietReplies(samples: FloatArray, occupied: List<IntRange>): List<IntRange> {
                if (!detect) return emptyList()
                assertEquals(if (withVoice) listOf(voice) else emptyList<IntRange>(), occupied)
                return listOf(quiet)
            }
            override fun transcribe(samples: FloatArray) = "普通记录"
            override fun recognizeOnDevice(samples: FloatArray) = SpeechRecognition("轻声记录")
        }
        AudioProcessor(disk, Any(), fake).drain({ true }) { record ?: "published-${it.clipId}" }
    }

    private fun quietScene(disk: AudioStore) = AudioLedger(disk).listConversations()
        .single { it.untranscribedInfo?.hasQuietReplies == true }

    private enum class Stop { STAGING, BEFORE_COMMIT, AFTER_COMMIT, BETWEEN_FILES, AFTER_FILES }

    private fun interrupted(dir: File, stop: Stop): EncryptedAudioStore {
        val index = JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB))
        val failing = object : AudioIndexDb by index {
            override fun write(change: AudioIndexChange) {
                val moving = change.state[QuietClipFiles.RECEIPT] != null
                if (moving && stop == Stop.BEFORE_COMMIT) throw IOException("fixture")
                if (stop == Stop.AFTER_FILES && !moving && QuietClipFiles.RECEIPT in change.state) throw IOException("fixture")
                index.write(change)
                if (moving && stop == Stop.AFTER_COMMIT) throw IOException("fixture")
                if (moving && stop == Stop.BETWEEN_FILES) {
                    val stage = dir.resolve(".quiet-transfer")
                    val next = stage.listFiles()!!.first()
                    check(next.renameTo(dir.resolve(next.name)))
                    throw IOException("fixture")
                }
            }
        }
        return EncryptedAudioStore(dir, key, openIndex = { _, _, _ -> failing }, syncDirectory = {
            if (it.name == ".quiet-transfer" && stop == Stop.STAGING) throw IOException("fixture")
        })
    }

    @Test fun theIndexCommitDecidesWhichFilesSurviveAnInterruptionWithOrWithoutOrdinarySpeech() {
        for (withVoice in listOf(true, false)) for (stop in Stop.entries) {
            val dir = temp.newFolder()
            val source = open(dir).addDaily()
            val original = dir.resolve("$source.pcm.enc").readBytes()
            assertThrows(IOException::class.java) { process(interrupted(dir, stop), withVoice) }
            val restored = open(dir)
            val beforeCommit = stop == Stop.STAGING || stop == Stop.BEFORE_COMMIT
            if (beforeCommit) {
                assertEquals(source, restored.clips().single().audioClipId())
                assertFalse(restored.clips().single().getBoolean("analyzed"))
                assertArrayEquals(original, dir.resolve("$source.pcm.enc").readBytes())
                assertArrayEquals(raw.bytes(), restored.backupPcm(source, raw.size))
            }
            process(restored, withVoice)
            val final = open(dir)
            val clip = quietScene(final).clipIds.single()
            assertArrayEquals(reply.bytes(), final.backupPcm(clip, reply.size))
            assertEquals(withVoice, final.hasStoredPcm(source))
            if (withVoice) {
                assertArrayEquals(expected.bytes(), final.backupPcm(source, raw.size))
                assertEquals(1, final.speakers().single().getInt("segments"))
            }
            assertEquals(if (withVoice) 2 else 1, final.clips().size)
            assertEquals(0, final.unindexedAudioCount())
            assertFalse(dir.resolve(".quiet-transfer").exists())
            assertNull(JsonFileAudioIndex(dir.resolve(AUDIO_INDEX_DB)).state(QuietClipFiles.RECEIPT))
        }
    }

    @Test fun aNewJournalRetainsTheBoundaryButAnOldJournalDoesNotOptIn() {
        for (review in listOf(true, false)) {
            val folder = temp.newFolder()
            val block = DailyBlock(at, "run", 0, daily, null, reviewQuietReplies = review)
            open(folder).dailyJournal.append(block, 0, raw)
            val disk = open(folder)
            assertTrue(disk.recoverDailyAudio(0, at + 10_000) { AudioStage.QUEUE })
            process(disk)
            assertEquals(review, disk.clips().any { it.isQuietReply() })
            assertArrayEquals((if (review) expected else raw).bytes(), disk.backupPcm(block.id, raw.size))
            assertFalse(folder.resolve("daily-pending/${block.id}.enc").exists())
        }
    }

    @Test fun expiredAndDeletedRepliesCannotReappearOrRemoveAnotherUntranscribedBlock() {
        val disk = open()
        val untouched = disk.addDaily(at + 90_000)
        process(disk, detect = false)
        val unchanged = temp.root.resolve("$untouched.pcm.enc").readBytes()
        disk.addDaily()
        process(disk, withVoice = false)
        val first = quietScene(disk)
        val firstId = first.clipIds.single()
        val ledger = AudioLedger(disk)
        ledger.confirmConversation(first.id, setOf(firstId))
        assertTrue(disk.deleteBetween(first.start, first.end))
        assertThrows(IllegalArgumentException::class.java) { ledger.confirmConversation(first.id, setOf(firstId)) }
        assertTrue(ledger.pendingTranscriptionStatuses().isEmpty())
        assertFalse(disk.hasStoredPcm(firstId))
        disk.addDaily(at + 10_000)
        process(disk, withVoice = false)
        val later = quietScene(disk)
        val laterId = later.clipIds.single()
        disk.prune(1, later.start + 86_400_000)
        assertTrue(disk.exists(laterId))
        disk.prune(1, later.start + 86_400_001)
        val cold = open()
        process(cold)
        assertFalse(cold.hasStoredPcm(laterId))
        assertNull(cold.conversation(later.id))
        assertNull(cold.conversation(first.id))
        assertTrue(cold.transcripts().isEmpty())
        assertEquals(untouched, cold.clips().single().audioClipId())
        assertArrayEquals(unchanged, temp.root.resolve("$untouched.pcm.enc").readBytes())
    }

    @Test fun storageReclamationOnlyRemovesPublishedAudioAndKeepsItsNeutralTextUntilRealDeletion() {
        val disk = open()
        val ordinary = disk.addDaily()
        process(disk)
        val ledger = AudioLedger(disk)
        val chosen = quietScene(disk)
        val id = chosen.clipIds.single()
        val record = "published-$id"
        val protection = AudioCleanupProtection()
        fun preview() = disk.publishedAudioPreview(protection) { _, _ -> true }
        assertTrue(preview().clipIds.isEmpty())
        ledger.confirmConversation(chosen.id, setOf(id))
        assertTrue(preview().clipIds.isEmpty())
        process(disk)
        disk.addDaily(at + 60_000)
        process(disk, withVoice = false)
        val waiting = quietScene(disk)
        assertEquals(setOf(id), preview().clipIds)
        val reclaimed = disk.reclaimPublishedAudio(preview(), protection) { _, _ -> true }
        assertFalse(reclaimed.incomplete)
        assertFalse(disk.hasStoredPcm(id))
        assertArrayEquals(expected.bytes(), disk.backupPcm(ordinary, expected.size))
        assertArrayEquals(reply.bytes(), disk.backupPcm(waiting.clipIds.single(), reply.size))
        val after = open()
        assertEquals("说话人未确认：轻声记录", AudioLedger(after).render(record, "fallback"))
        assertEquals(waiting.id, quietScene(after).id)
        after.clear()
        val cleared = open()
        assertTrue(cleared.clips().isEmpty())
        assertNull(cleared.conversation(waiting.id))
        assertEquals("说话人未确认：轻声记录", AudioLedger(cleared).render(record, "fallback"))
        cleared.deleteRecord(record)
        val deleted = open()
        assertTrue(deleted.transcripts().isEmpty())
        assertNull(deleted.conversation(chosen.id))
    }

    @Test fun aSegmentCutCanRetireTheOnlyQuietLineWithoutTouchingRegisteredOrdinaryPcm() {
        val disk = open()
        val source = disk.addDaily()
        process(disk)
        val row = quietScene(disk)
        val id = row.clipIds.single()
        val root = "01JF" + "0".repeat(20) + "Q1"
        val earlier = disk.cutDigests(temp.root.resolve("$source.pcm.enc"))
        val ledger = AudioLedger(disk)
        ledger.confirmConversation(row.id, setOf(id))
        process(disk, record = root)
        val sourceRow = ledger.listConversations().single { it.id != row.id }
        ledger.confirmConversation(sourceRow.id, setOf(source))
        process(disk)
        val text = disk.transcript("published-$source")!!.toString()
        val firstFrame = disk.clip(source)!!.getLong("cutFirst")
        assertEquals(firstFrame + quiet.first, disk.clip(id)!!.getLong("cutFirst"))
        val block = SegmentDeleteBlock(id, 0L, reply.size, temp.root.resolve("$id.pcm.enc").cutDigest())
        val plan = SegmentDeletePlan("hub", "cut", segmentOrigin(row.id), "v1", 0, 1,
            0L until reply.size.toLong(), listOf(block), listOf(SegmentRoot(root, id, emptyList())))
        val swap = SegmentIndexRows(disk.indexDbOrNull()!!)
        val entry = swap.entry(plan)
        assertTrue(disk.silenceSamples(id, block.ranges(listOf(plan.cut))))
        disk.segmentExclusive {
            disk.segmentFence(listOf(id), true)
            swap.apply(plan, entry)
            disk.segmentFence(emptyList(), false)
        }
        assertTrue(disk.pcm(id).all { it == 0f })
        process(open())
        val cold = open()
        assertNull(cold.transcript(root))
        assertNull(cold.conversation(row.id))
        assertFalse(cold.hasStoredPcm(id))
        assertEquals(text, cold.transcripts().single().toString())
        assertEquals(earlier, cold.cutDigests(temp.root.resolve("$source.pcm.enc")))
        assertArrayEquals(expected.bytes(), cold.backupPcm(source, raw.size))
    }

    @Test fun anOldBackupCannotReintroduceSeparatedSamplesAndADamagedReplyCannotBeConfirmed() {
        val disk = open()
        val source = disk.addDaily()
        val file = temp.root.resolve("$source.pcm.enc")
        val before = file.readBytes()
        process(disk)
        val after = file.readBytes()
        val row = quietScene(disk)
        val candidate = row.clipIds.single()
        temp.root.resolve("$source.pcm.enc.bak").writeBytes(before)
        assertFalse(disk.exists(source))
        assertThrows(IllegalStateException::class.java) { disk.backupPcm(source, raw.size) }
        assertArrayEquals(after, file.readBytes())
        val damaged = temp.root.resolve("$candidate.pcm.enc")
        damaged.writeBytes(damaged.readBytes().copyOf(6))
        val ledger = AudioLedger(disk)
        assertThrows(CorruptAudioFile::class.java) { ledger.confirmConversation(row.id, setOf(candidate)) }
        assertFalse(ledger.isConversationConfirmed(row.id))
        assertTrue(ledger.pendingTranscriptionStatuses().isEmpty())
        assertTrue(open().transcripts().isEmpty())
    }

    private class OfflineStorage : PhoneStorage {
        val blocks = mutableMapOf<String, ByteArray>()
        override fun delete(name: String, tag: String, version: String?) = error("No backup cleanup requested")
        override fun read(name: String, limit: Int, head: Boolean) = blocks[name]?.let {
            RemoteBytes(if (head) byteArrayOf() else it.copyOf(), sha256(it).hexText(), it.size.toLong())
        }
        override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
            if (create) check(name !in blocks)
            if (priorTag != null) check(read(name, 0, true)?.tag == priorTag)
            blocks[name] = bytes.copyOf()
        }
    }

    private fun PhoneBackup.recovered(point: PhonePoint): List<ByteArray> {
        val stream = ByteArrayOutputStream()
        exportAudio(temp.root, point, { "empty.device" }) { stream }
        return ZipInputStream(stream.toByteArray().inputStream()).use { input ->
            buildList {
                while (input.nextEntry != null) {
                    val wave = input.readBytes()
                    add(wave.copyOfRange(44, wave.size))
                }
            }
        }
    }

    @Test fun changedSourceKeepsItsLocalIdButGetsNewBackupBytesAndAnEarlierPublishedFileStaysBitExact() {
        val disk = open()
        val old = raw.reversedArray()
        val priorId = disk.addDaily(at - 80_000, old)
        process(disk, detect = false)
        val ledger = AudioLedger(disk)
        val prior = ledger.listConversations().single()
        ledger.confirmConversation(prior.id, setOf(priorId))
        process(disk, detect = false)
        val priorSealed = temp.root.resolve("$priorId.pcm.enc").readBytes()
        val saved = disk.transcripts().single().toString()
        val source = disk.addDaily()
        val remote = OfflineStorage()
        PhoneBackup(remote, newPhoneBackupKey()).use { backup ->
            fun snapshot() = PhoneRecordings(Any(), disk, { 0 }) {}
            fun save(recordings: PhoneRecordings) = backup.save(PhoneScope.All, "synthetic.phone",
                { it.write(byteArrayOf(2)) }, { recordings.clips }, recordings::verify)
            val before = save(snapshot())
            val stale = snapshot()
            process(disk)
            assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { stale.verify() }.issue)
            val after = save(snapshot())
            assertEquals(3, after.clips)
            assertArrayEquals(raw.bytes(), backup.recovered(before).last())
            val restored = backup.recovered(after)
            assertArrayEquals(old.bytes(), restored[0])
            assertArrayEquals(expected.bytes(), restored[1])
            assertArrayEquals(reply.bytes(), restored[2])
            val row = quietScene(disk)
            assertEquals(DeleteConversationAudioResult.DELETED,
                disk.deleteConversationAudio(row.id, row.untranscribedClipIds.toSet()))
            val latest = backup.recovered(save(snapshot()))
            assertEquals(2, latest.size)
            assertArrayEquals(old.bytes(), latest[0])
            assertArrayEquals(expected.bytes(), latest[1])
            assertArrayEquals(reply.bytes(), backup.recovered(after).last())
        }
        val restarted = open()
        assertArrayEquals(priorSealed, temp.root.resolve("$priorId.pcm.enc").readBytes())
        assertEquals(saved, restarted.transcripts().single().toString())
        assertArrayEquals(expected.bytes(), restarted.backupPcm(source, raw.size))
        assertEquals(listOf(source), AudioLedger(restarted).listConversations().single().untranscribedClipIds)
    }
}
