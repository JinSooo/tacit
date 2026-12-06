package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.InvalidKeyException
import javax.crypto.spec.SecretKeySpec

class AudioMetadataRecoveryTest {
    @get:Rule val temp = TemporaryFolder()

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

        store.deleteRecord("fictional-record") { true }
        store.applyRemoteCleanup(0, before = null, refs = setOf("fictional-record")) { "fictional-record" }
        assertTrue(olderMeta.exists() && olderPcm.exists() && recentMeta.exists() && recentPcm.exists())

        store.applyRemoteCleanup(0, before = now - DAY, refs = emptySet()) { it }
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
        val openKey: (File) -> SecretKeySpec = { SecretKeySpec(ByteArray(32) { 1 }, "AES") }
        EncryptedAudioStore(dir, openKey).clear() // Initialize the wrapped key before adding test files.
        return dir to EncryptedAudioStore(dir, openKey)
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
        index.getJSONArray("speakers").put(voice)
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
