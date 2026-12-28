package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.spec.SecretKeySpec

class AudioPcmBackupTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 6 }, "AES") }
    private val pcm = ShortArray(SAMPLE_RATE) { (it + 1).toShort() }
    private val decoded = FloatArray(pcm.size) { pcm[it] / 32768f }
    private val id = "00000000-0000-0000-0000-000000000444"
    private fun file(dir: File, suffix: String = "") = File(dir, "$id.pcm.enc$suffix")

    private fun backupOnly(dir: File, published: Boolean = true): EncryptedAudioStore {
        val store = jvmAudioStore(dir, key)
        store.add(pcm, 1000L, id = id)
        val voice = JSONObject().put("id", "v").put("me", true).putVector("vector", floatArrayOf(1f, 0f))
            .put("segments", 1).put("seconds", 1).put("conversations", JSONArray(listOf("room")))
        store.addSpeaker(voice)
        store.addConversation(JSONObject().put("id", "room").put("labels", JSONObject().put("v", 1))
            .put("userConfirmedClips", JSONArray(listOf(id))).put("confirmedOwnersOnly", true))
        val row = JSONObject().put("speaker", "v").put("start", 0).put("length", pcm.size).put("done", published)
        val clip = store.clip(id)!!.put("analyzed", true).put("conversation", "room").put("utterances", JSONArray().put(row))
        if (published) {
            row.put("record", "r").put("text", "纸船")
            AudioLedger(store).persistTranscript(clip, "r")
            row.remove("text")
        }
        store.commit(listOf(clip), listOf(voice))
        assertTrue(file(dir).renameTo(file(dir, ".bak")))
        return jvmAudioStore(dir, key)
    }

    @Test fun aCommittedBackupIsAvailableToQueriesAndPendingWorkBeforeTheFirstRead() {
        for (published in listOf(true, false)) {
            val dir = temp.newFolder()
            val store = backupOnly(dir, published)
            store.reconcileFiles()
            assertNotNull(store.clip(id))
            val ledger = AudioLedger(store)
            val queries = AudioQueries(store, ledger, { 0 })
            assertTrue(queries.listSpeakers().single().sampleAvailable)
            val room = queries.listConversations().single()
            assertTrue(room.audioAvailable)
            assertEquals(!published, room.hasUntranscribedClips)
            val detail = ledger.renderDetails(mapOf("r" to "我：纸船"), now = 3000,
                hasPlayableRecord = { clip, record -> clip == id && record == "r" }).getValue("r")
            assertEquals(published, detail.audio.isNotEmpty())
            assertFalse(file(dir).exists())
            assertTrue(file(dir, ".bak").isFile)
            var publications = 0
            val engine = object : SpeechEngine {
                override fun segments(pcm: FloatArray) = error("Already analyzed")
                override fun transcribe(samples: FloatArray): String {
                    assertArrayEquals(decoded, samples, 0f)
                    return "纸船"
                }
            }
            val processor = AudioProcessor(store, Any(), engine)
            repeat(2) { processor.drain({ true }) { publications++; "r" } }
            assertEquals(if (published) 0 else 1, publications)
            assertArrayEquals(decoded, store.pcm(id), 0f)
            assertTrue(file(dir).isFile)
            assertFalse(file(dir, ".bak").exists())
            assertEquals(1, jvmAudioStore(dir, key).transcripts().size)
        }
    }

    @Test fun anInterruptedLegacyWriteCanLeaveAPartialMainBesideTheCommittedBackup() {
        val dir = temp.newFolder()
        backupOnly(dir)
        file(dir).writeBytes(byteArrayOf(1, 2, 3))
        val store = jvmAudioStore(dir, key)
        assertTrue(store.exists(id))
        assertEquals(3L, file(dir).length())
        assertTrue(file(dir, ".bak").isFile)
        assertArrayEquals(decoded, store.pcm(id), 0f)
        assertFalse(file(dir, ".bak").exists())
        assertArrayEquals(decoded, jvmAudioStore(dir, key).pcm(id), 0f)
    }

    @Test fun backupVisibilityFollowsTheCutFenceAndADeleteRemovesEveryCopy() {
        val dir = temp.newFolder()
        val store = backupOnly(dir)
        val other = jvmAudioStore(dir, key)
        other.clips()
        store.segmentFence(listOf(id), true)
        assertFalse(other.exists(id))
        assertThrows(IllegalStateException::class.java) { other.pcm(id) }
        assertTrue(other.clips().isEmpty())
        assertTrue(file(dir, ".bak").isFile)
        store.segmentFence(emptyList(), false)
        assertTrue(other.exists(id))
        file(dir, ".new").writeBytes(byteArrayOf(1, 2, 3))
        store.deleteRecord("r")
        val reopened = jvmAudioStore(dir, key)
        assertFalse(reopened.exists(id))
        assertNull(reopened.clip(id))
        assertFalse(dir.list()!!.any { it.startsWith("$id.pcm.enc") })
    }

    @Test fun anUncommittedFileAndAnUnindexedBackupAreNotAvailable() {
        val dir = temp.newFolder()
        val store = backupOnly(dir)
        assertTrue(file(dir, ".bak").renameTo(file(dir, ".new")))
        assertFalse(store.exists(id))
        assertFalse(AudioLedger(store).listConversations().single().audioAvailable)
        store.reconcileFiles()
        assertNull(store.clip(id))
        // Even valid ciphertext left without a committed index row cannot bring back a clip.
        assertTrue(file(dir, ".new").renameTo(file(dir, ".bak")))
        val reopened = jvmAudioStore(dir, key)
        assertFalse(reopened.exists(id))
        assertTrue(reopened.clips().isEmpty())
        assertFalse(AudioLedger(reopened).listConversations().single().audioAvailable)
        assertThrows(IllegalStateException::class.java) { reopened.pcm(id) }
        assertTrue(file(dir, ".bak").isFile)
    }

    @Test fun pendingImportAndAStaleBackupAfterDeletionCannotBecomePlayable() {
        val dir = temp.newFolder()
        val store = backupOnly(dir)
        val stale = file(dir, ".bak").readBytes()
        val clip = store.clip(id)!!
        store.saveClip(clip.put("pendingImport", true))
        val pending = jvmAudioStore(dir, key)
        assertFalse(pending.exists(id))
        assertThrows(IllegalStateException::class.java) { pending.pcm(id) }
        clip.remove("pendingImport")
        store.saveClip(clip)
        store.deleteRecord("r")
        file(dir, ".bak").writeBytes(stale)
        val reopened = jvmAudioStore(dir, key)
        reopened.reconcileFiles()
        assertFalse(reopened.exists(id))
        assertNull(reopened.transcript("r"))
        assertNull(reopened.clip(id))
        assertThrows(IllegalStateException::class.java) { reopened.pcm(id) }
        assertThrows(IllegalStateException::class.java) { reopened.backupPcm(id, pcm.size) }
        assertFalse(file(dir).exists())
    }

    @Test fun aColdPendingCutCannotRecoverABackupOrReplaceItsIndex() {
        val dir = temp.newFolder()
        backupOnly(dir)
        val cold = temp.newFolder()
        dir.copyRecursively(cold)
        assertTrue(File(cold, "segment-ready").mkdir())
        val store = jvmAudioStore(cold, key)
        assertFalse(store.exists(id))
        assertThrows(IllegalStateException::class.java) { store.pcm(id) }
        assertTrue(file(cold, ".bak").isFile)
        assertFalse(file(cold).exists())
    }

    @Test fun failedAuthenticationOrConflictingCommitEvidenceCannotPromoteABackup() {
        for (damage in listOf("ciphertext", "length", "staged", "journal")) {
            val dir = temp.newFolder()
            val store = backupOnly(dir)
            val backup = file(dir, ".bak")
            when (damage) {
                "ciphertext" -> backup.writeBytes(backup.readBytes().apply { this[lastIndex] = (last() + 1).toByte() })
                "length" -> store.saveClip(store.clip(id)!!.put("samples", pcm.size - 1))
                "staged" -> file(dir, ".new").writeBytes(backup.readBytes())
            }
            val reopened = jvmAudioStore(dir, key, segmentIdle = { damage != "journal" })
            assertFalse(damage, reopened.exists(id))
            assertThrows(damage, Exception::class.java) { reopened.pcm(id) }
            assertFalse(file(dir).exists())
            assertTrue(backup.isFile)
            assertNotNull(reopened.clip(id))
        }
    }

    @Test fun retentionClearsACommittedBackupWithoutRemovingItsTranscript() {
        val dir = temp.newFolder()
        val store = backupOnly(dir)
        assertTrue(store.exists(id))
        store.prune(1, 200_000_000L)
        val reopened = jvmAudioStore(dir, key)
        assertFalse(reopened.exists(id))
        assertFalse(file(dir, ".bak").exists())
        assertNull(reopened.clip(id))
        assertNotNull(reopened.transcript("r"))
    }

    @Test fun anOlderBackupCannotUndoAPeriodDeletionOfAnUnpublishedTail() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        val half = pcm.size / 2
        store.add(pcm, 1000, captureRun = "run", id = id)
        val next = store.add(pcm, 2000, captureRun = "run")
        val first = JSONObject().put("start", 0).put("length", half).put("speaker", "v")
        val second = JSONObject().put("start", half).put("length", half).put("speaker", "v")
            .put("nextAudio", AudioContinuation(next, half).json())
        store.save(store.clip(id)!!.put("analyzed", true).put("utterances", JSONArray().put(first).put(second)),
            store.clip(next)!!.put("previousAudio", AudioContinuation(id, half).json()))
        val old = file(dir).readBytes()
        store.erasePeriod(2100, 3000)
        val expected = decoded.copyOf().apply { fill(0f, half, size) }
        assertArrayEquals(expected, store.pcm(id), 0f)
        val scrubbed = file(dir).readBytes()
        assertTrue(file(dir).delete())
        file(dir, ".bak").writeBytes(old)
        val reopened = jvmAudioStore(dir, key)
        assertFalse(reopened.exists(id))
        assertThrows(IllegalStateException::class.java) { reopened.pcm(id) }
        assertFalse(file(dir).exists())
        file(dir, ".bak").writeBytes(scrubbed)
        assertTrue(reopened.exists(id))
        assertArrayEquals(expected, reopened.pcm(id), 0f)
    }

    @Test fun aBackupCanPrecedeItsFirstAnalysisAndSurviveLegacyMigration() {
        val dir = temp.newFolder()
        val writer = jvmAudioStore(dir, key)
        val clip = JSONObject().put("id", id).put("samples", pcm.size).put("start", 1000L)
            .put("analyzed", false).put("utterances", JSONArray())
        writer.writeLegacy("$id$META", clip.toString().toByteArray())
        val raw = java.nio.ByteBuffer.allocate(pcm.size * 2).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        pcm.forEach { raw.putShort(it) }
        writer.writeLegacy("$id.pcm.enc", raw.array())
        assertTrue(file(dir).renameTo(file(dir, ".bak")))
        val store = jvmAudioStore(dir, key)
        assertTrue(store.exists(id))
        assertNotNull(store.clip(id))
        assertNotNull(store.indexDbOrNull())
        assertTrue(file(dir, ".bak").exists())
        assertArrayEquals(decoded, store.pcm(id), 0f)
    }
}
