package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.security.InvalidKeyException
import java.util.UUID
import javax.crypto.spec.SecretKeySpec

class AudioMetadataRecoveryTest {
    @get:Rule val temp = TemporaryFolder()
    private val openKey: (File) -> SecretKeySpec = { SecretKeySpec(ByteArray(32) { 1 }, "AES") }

    private fun failedSave(dir: File, start: Long, withPcm: Boolean = true): DailyBlock {
        val store = EncryptedAudioStore(dir, openKey, openIndex = { file, _, _ ->
            val db = JsonFileAudioIndex(file)
            object : AudioIndexDb by db {
                override fun write(change: AudioIndexChange) {
                    if (change.clips.isNotEmpty()) throw IOException("Synthetic full volume")
                    db.write(change)
                }
            }
        }, syncDirectory = {})
        val block = DailyBlock(start, "run", 0, "session", null)
        store.dailyJournal.append(block, 0, ShortArray(SAMPLE_RATE))
        if (withPcm) assertThrows(IOException::class.java) {
            store.add(ShortArray(2 * SAMPLE_RATE), start, id = block.id)
        }
        return block
    }

    @Test fun unreadableOrUnknownStopFormatRequiresRetryBeforeReportingRecentDeletion() {
        val dir = temp.newFolder()
        val now = 1_800_000_000_000L
        val from = now - 15 * 60_000L
        val block = failedSave(dir, from - 1_500)
        val store = jvmAudioStore(dir, openKey)
        val pending = dir.resolve("daily-pending/${block.id}.enc")
        val audio = dir.resolve("${block.id}.pcm.enc")
        // The JVM can generate real v3 compressed PCM without the device's native FLAC library.
        store.writeVersion3(audio.name, ByteArray(4 * SAMPLE_RATE))
        val packed = audio.readBytes()
        assertTrue(packed.size < SAMPLE_RATE * 2)
        assertTrue(audio.setReadable(false, false))
        val unreadable = try {
            assertThrows(IOException::class.java) { audio.readBytes() }
            store.deleteBetween(from, now)
        } finally { assertTrue(audio.setReadable(true)) }
        assertTrue(pending.isFile && audio.isFile)
        audio.writeBytes(packed.copyOf().apply { this[0] = 99 })
        val unknown = store.deleteBetween(from, now)
        assertTrue(pending.isFile && audio.isFile)
        audio.writeBytes(packed.copyOf().apply { this[0] = 2 })
        assertFalse("A raw version byte alone cannot establish duration", store.deleteBetween(from, now))
        audio.writeBytes(packed)
        assertTrue(store.deleteBetween(from, now))
        assertFalse(pending.exists() || audio.exists())
        val reopened = jvmAudioStore(dir, openKey)
        assertTrue(reopened.recoverDailyAudio(0, now) { AudioStage.QUEUE })
        assertTrue(reopened.clips().isEmpty())
        assertEquals(false to false, unreadable to unknown)
    }

    @Test fun shorteningCountsPendingAudioWithoutAFinalFile() = checkShortening(withPcm = false)
    @Test fun shorteningCountsPendingAudioWithALaterFinalFileOnce() = checkShortening(withPcm = true)

    private fun checkShortening(withPcm: Boolean) {
        val now = 1_800_000_000_000L
        val cutoff = now - 3 * DAY
        val dir = temp.newFolder()
        val block = failedSave(dir, cutoff - 10_000, withPcm)
        val pending = dir.resolve("daily-pending/${block.id}.enc")
        val audio = dir.resolve("${block.id}.pcm.enc")
        assertTrue(pending.setLastModified(cutoff + 10_000))
        if (withPcm) assertTrue(audio.setLastModified(cutoff + 10_000))
        val store = jvmAudioStore(dir, openKey)
        assertTrue(store.clips().isEmpty())
        val times = store.retentionTimes()
        assertEquals(times, store.retentionTimes())
        assertTrue(pending.isFile)
        assertEquals(withPcm, audio.isFile)
        store.prune(3, now)
        assertFalse(pending.exists() || audio.exists())
        val reopened = jvmAudioStore(dir, openKey)
        assertTrue(reopened.recoverDailyAudio(0, now) { AudioStage.QUEUE })
        assertTrue(reopened.clips().isEmpty())
        assertEquals(1, AudioPolicy.shorteningDeletionCount(0, 3, now, times.asSequence()))
        assertEquals(listOf(block.start), times)
    }

    @Test fun pendingRecordingAtCutoffIgnoresAnOlderFileTimeAndAnIndexedCopyDoesNotCountTwice() {
        val dir = temp.newFolder()
        val now = 1_800_000_000_000L
        val cutoff = now - 3 * DAY
        val block = failedSave(dir, cutoff)
        val audio = dir.resolve("${block.id}.pcm.enc")
        assertTrue(audio.setLastModified(cutoff - 10_000))
        val store = jvmAudioStore(dir, openKey)
        val committed = block.copy(start = cutoff - 1, id = UUID.randomUUID().toString())
        store.dailyJournal.append(committed, 0, ShortArray(SAMPLE_RATE))
        store.add(ShortArray(SAMPLE_RATE), committed.start, id = committed.id)
        assertEquals(listOf(committed.start, block.start), store.retentionTimes().sorted())
        store.prune(3, now)
        assertFalse(store.exists(committed.id))
        assertTrue(audio.isFile)
        assertTrue(store.recoverDailyAudio(3, now) { AudioStage.QUEUE })
        assertEquals(block.id, store.clips().single().audioClipId())
    }

    @Test fun tornFirstCheckpointUsesTheSameFileTimeForPreviewAndPruning() {
        val dir = temp.newFolder()
        val now = 1_800_000_000_000L
        val cutoff = now - 3 * DAY
        val block = failedSave(dir, cutoff + 10_000)
        val pending = dir.resolve("daily-pending/${block.id}.enc")
        val audio = dir.resolve("${block.id}.pcm.enc")
        pending.writeBytes(byteArrayOf(0))
        assertTrue(pending.setLastModified(cutoff - 10_000))
        assertTrue(audio.setLastModified(cutoff + 10_000))
        val store = jvmAudioStore(dir, openKey)
        assertEquals(listOf(pending.lastModified()), store.retentionTimes())
        store.prune(3, now)
        assertFalse(pending.exists() || audio.exists())
    }

    @Test fun formatSettingsFindUnindexedCompressedAudioWithoutRescanningOnEachRead() {
        val dir = object : File(temp.newFolder().path) {
            var scans = 0
            override fun list(): Array<String>? = super.list().also { scans++ }
            override fun listFiles(): Array<File>? = super.listFiles().also { scans++ }
        }
        val id = UUID.randomUUID().toString()
        jvmAudioStore(dir, openKey).writeVersion3("$id.pcm.enc", ByteArray(4 * SAMPLE_RATE))
        val store = jvmAudioStore(dir, openKey)
        val read = AudioQueries(store, AudioLedger(store), { 0 })
        val onlyFile = read.storageUsage()
        assertEquals(0, onlyFile.clips)
        assertFalse(onlyFile.packedModels)
        assertTrue(onlyFile.canRestore)
        val scans = dir.scans
        assertTrue(scans > 0)
        repeat(5) { assertTrue(read.storageUsage().canRestore) }
        assertEquals(scans, dir.scans)
        store.clear()
        val empty = read.storageUsage()
        assertFalse(empty.canRestore)
        assertTrue(empty.copy(packedModels = true).canRestore)
        store.add(ShortArray(SAMPLE_RATE), 1_800_000_000_000L)
        assertTrue(read.storageUsage().canRestore)
    }

    @Test fun expiredUnreadableMetadataAndPcmAreRemovedAndUnusedSpeakersAreCleaned() {
        val (dir, store) = audioStore()
        val (meta, pcm) = damagedClip(dir, "001", System.currentTimeMillis() - 8 * DAY)
        store.addUnconfirmedVoice()
        assertTrue(meta.exists() && pcm.exists())
        assertEquals(1, store.speakers().size)

        store.prune(7)

        assertFalse("Expired metadata still exists", meta.exists())
        assertFalse(pcm.exists())
        assertTrue(store.speakers().isEmpty())
        assertFalse(File(dir, "fictional-speaker.speaker.enc").exists())
    }

    @Test fun unlimitedRetentionKeepsUnreadableMetadataAndPcm() {
        val (dir, store) = audioStore()
        val (meta, pcm) = damagedClip(dir, "001", System.currentTimeMillis() - 8 * DAY)
        store.addUnconfirmedVoice()

        store.prune(0)

        assertTrue("Unlimited retention keeps unreadable metadata", meta.exists())
        assertTrue(pcm.exists())
        assertEquals(1, store.speakers().size)
    }

    @Test fun clearingUnreadableMetadataLetsLaterUnusedSpeakersBeCleaned() {
        val (dir, store) = audioStore()
        val (meta, pcm) = damagedClip(dir, "001", System.currentTimeMillis())
        store.addUnconfirmedVoice()
        store.deleteRecord("fictional-record")
        assertEquals(1, store.speakers().size)

        store.clear()
        assertFalse(meta.exists() || pcm.exists())
        store.addUnconfirmedVoice()
        store.deleteRecord("fictional-record")

        assertTrue("A cleared store can reclaim unused voices", store.speakers().isEmpty())
    }

    @Test fun timeRangeCleanupUsesUnreadableMetadataTimestampAndRecordDeletionLeavesItAlone() {
        val (dir, store) = audioStore()
        val now = System.currentTimeMillis()
        val (olderMeta, olderPcm) = damagedClip(dir, "001", now - 2 * DAY)
        val (recentMeta, recentPcm) = damagedClip(dir, "002", now - DAY)
        store.addUnconfirmedVoice()

        // An unrelated request can finish. A matching source must wait for boundaries or expiry.
        store.deleteRecord("unrelated") { false }
        store.applyExplicitCleanup(before = null, refs = setOf("unrelated")) { it }
        val affected = olderMeta.name.removeSuffix(META)
        assertThrows(IllegalStateException::class.java) { store.deleteRecord("fictional-record") { it == affected } }
        assertThrows(IllegalStateException::class.java) {
            store.applyExplicitCleanup(before = null, refs = setOf(affected)) { it }
        }
        assertTrue(olderMeta.exists() && olderPcm.exists() && recentMeta.exists() && recentPcm.exists())

        store.applyExplicitCleanup(before = now - DAY, refs = emptySet()) { it }
        assertFalse("Remote cleanup includes unreadable recordings within its time range", olderMeta.exists())
        assertFalse(olderPcm.exists())
        assertTrue(recentMeta.exists() && recentPcm.exists())
        assertEquals(1, store.speakers().size)

        val owner = store.add(ShortArray(SAMPLE_RATE) { 1 }, now - DAY)
        val ownerClip = store.clips().single { it.audioClipId() == owner }
        val tail = AudioContinuation(recentMeta.name.removeSuffix(META), 4800)
        val row = JSONObject().put("start", 0).put("length", SAMPLE_RATE)
            .put("speaker", "fictional-speaker").put("nextAudio", tail.json())
        store.saveClip(ownerClip.put("analyzed", true).put("utterances", JSONArray().put(row)))

        // The entire tail is inside the range, even though its damaged PCM cannot be scrubbed in place.
        store.deleteBetween(now - DAY, now)
        assertFalse(store.exists(owner))
        assertFalse(recentMeta.exists() || recentPcm.exists())
        assertTrue(store.speakers().isEmpty())
    }

    private fun audioStore(): Pair<File, EncryptedAudioStore> {
        val dir = temp.newFolder()
        jvmAudioStore(dir, openKey).clear() // Initialize the wrapped key before adding test files.
        return dir to jvmAudioStore(dir, openKey)
    }

    private fun damagedClip(dir: File, suffix: String, modified: Long): Pair<File, File> {
        val id = "00000000-0000-0000-0000-000000000$suffix"
        val meta = File(dir, "$id$META").apply {
            writeBytes(byteArrayOf(2))
            assertTrue(setLastModified(modified))
        }
        val pcm = File(dir, "$id.pcm.enc").apply { writeBytes(byteArrayOf(2)) }
        return meta to pcm
    }

    private fun EncryptedAudioStore.addUnconfirmedVoice() {
        val voice = JSONObject().put("id", "fictional-speaker")
        addSpeaker(voice)
        saveSpeakers(listOf(voice))
    }

    private companion object {
        const val DAY = 86_400_000L
    }

    @Test fun damagedMetadataDoesNotHideOtherClipsOrMakeTheirAudioOrphaned() {
        val directory = File("synthetic-audio")
        val good = "00000000-0000-0000-0000-000000000001"
        val malformed = "00000000-0000-0000-0000-000000000002"
        val unreadable = "00000000-0000-0000-0000-000000000003"
        val orphan = "00000000-0000-0000-0000-000000000004"
        val files = arrayOf("$malformed$META", "$unreadable$META.bak", "$good$META.bak",
            "$malformed.pcm.enc", "$unreadable.pcm.enc", "$good.pcm.enc", "$orphan.pcm.enc")
            .map { File(directory, it) }.toTypedArray()
        val reported = mutableListOf<String>()
        val clips = readAudioItems(files, META, { file ->
            when (file.name) {
                "$unreadable$META" -> throw CorruptAudioFile()
                "$malformed$META" -> JSONObject().put("id", malformed).toString().toByteArray()
                "$good$META" -> JSONObject().put("id", good).put("start", 123L).put("samples", 16000)
                    .put("analyzed", false).put("utterances", JSONArray()).toString().toByteArray()
                else -> error("Unexpected file")
            }
        }) { id, _ -> reported += id }

        assertEquals(listOf(good), clips.map { it.audioClipId() })
        assertEquals(listOf(malformed, unreadable), reported)
        assertEquals(listOf("$orphan.pcm.enc"), unindexedAudioFiles(files, setOf(good)).map { it.name })
    }

    @Test fun sharedKeyFailureAbortsLoadInsteadOfMakingEveryClipLookDamaged() {
        val files = arrayOf(File("synthetic-audio", "00000000-0000-0000-0000-000000000001$META"))
        assertThrows(InvalidKeyException::class.java) {
            readAudioItems(files, META, { throw InvalidKeyException() }) { _, _ -> fail("Shared key failure is not item corruption") }
        }
    }
}
