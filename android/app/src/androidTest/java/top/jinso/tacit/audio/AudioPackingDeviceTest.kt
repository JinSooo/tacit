package top.jinso.tacit.audio

import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

// Deterministic, correlated samples with abrupt changes in level. No microphone or stored speech.
internal fun varyingLevel(size: Int): ShortArray {
    var state = 9123
    var previous = 0
    return ShortArray(size) { i ->
        state = state * 1664525 + 1013904223
        val delta = ((state ushr 16) - 32768) shr (4 + i / 256 % 11)
        previous = delta + ((previous * 7) shr 3)
        previous.toShort()
    }
}

/** Real Keystore, JNI, file sync and encrypted index. Only isolated, generated sample buffers. */
class AudioPackingDeviceTest {
    private val lock = Any()
    private val now = System.currentTimeMillis()
    private val samples = ShortArray(30 * SAMPLE_RATE) {
        when (it % 997) {
            0 -> Short.MIN_VALUE
            1 -> Short.MAX_VALUE
            else -> (it % 217 - 109).toShort()
        }
    }
    private val pcm = ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        .apply { asShortBuffer().put(samples) }.array()

    private fun isolated(test: (File, EncryptedAudioStore) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext.noBackupFilesDir
        val dir = File(base, "packing-${UUID.randomUUID()}")
        try { test(dir, open(dir)) } finally { dir.deleteRecursively() }
    }
    private fun open(dir: File) = EncryptedAudioStore(dir, ::openAudioKeystoreKey)
    private fun raw(store: EncryptedAudioStore): String {
        store.formats.setLegacy(true)
        return store.add(samples, now, firstFrame = 0).also { store.formats.setLegacy(false) }
    }
    private fun maintenance(store: EncryptedAudioStore, playing: String? = null) =
        AudioPacking(store, lock, {}, {}, { false }) { AudioCleanupProtection(playingClip = playing) }

    @Test fun chargingPassShrinksLiveFlacWithoutChangingRegistrationOrBackup() = isolated { dir, store ->
        val input = varyingLevel(30 * SAMPLE_RATE)
        val id = store.add(input, now, firstFrame = 0)
        val file = dir.resolve("$id.pcm.enc")
        val live = file.readBytes()
        val original = store.cutDigests(file).second
        val backup = store.backupPcm(id, input.size)
        val stamp = file.lastModified()
        val index = store.indexText()
        assertEquals(4, live[0].toInt())
        runBlocking { assertTrue(maintenance(store).compact { true }) }
        assertTrue("Archive should save at least one page", file.length() <= live.size - 4096)
        assertEquals(5, store.versionOf(file.name))
        assertEquals(index, store.indexText())
        val fresh = open(dir)
        assertEquals(stamp, file.lastModified())
        assertEquals(original, fresh.cutDigests(file).second)
        assertArrayEquals(backup, fresh.backupPcm(id, input.size))
        assertArrayEquals(FloatArray(input.size) { input[it] / 32768f }, fresh.pcm(id), 0f)
        val compressed = file.readBytes()
        runBlocking { assertTrue(maintenance(fresh).compact { true }) }
        assertArrayEquals(compressed, file.readBytes())
        val task = maintenance(fresh)
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        assertEquals(original, file.cutDigest())
        assertArrayEquals(backup, open(dir).backupPcm(id, input.size))
    }

    @Test fun archiveBitstreamIsStableAndRejectsInvalidLengthTruncationAndTrailingData() {
        val bytes = ByteBuffer.allocate(30 * SAMPLE_RATE * 2).order(ByteOrder.LITTLE_ENDIAN)
            .apply { asShortBuffer().put(varyingLevel(30 * SAMPLE_RATE)) }.array()
        val raw = ByteArray(bytes.size + AUDIO_SEAL_BYTES).apply { this[0] = 2 }
        val packed = checkNotNull(PackedPcm.smallerArchive(bytes, null, raw))
        // Golden v5 bytes from the independent desktop build. The encrypted
        // envelope header (IV and both commitments) is outside this vector.
        val start = 12 + 32 + 32
        val hash = MessageDigest.getInstance("SHA-256")
        hash.update(packed, start, packed.size - start)
        assertEquals("2252574918cccd44a10458f44e067d594fa7615f77c55a300e7289a449799a42",
            hash.digest().joinToString("") { "%02x".format(it) })
        assertArrayEquals(bytes, PackedPcm.unpack(5, packed))
        for (bad in listOf(packed.copyOf(start + 8), packed.copyOf(packed.size - 1),
                packed + 0.toByte(), packed.copyOf().apply { fill(-1, start, start + 4) },
                packed.copyOf().apply { this[start + 4] = 1 },
                packed.copyOf().apply { this[lastIndex / 2]++ },
                packed.copyOf().apply { this[start - 1]++ })) {
            assertThrows(CorruptAudioFile::class.java) { PackedPcm.unpack(5, bad) }
        }
        assertThrows(CorruptAudioFile::class.java) { PackedPcm.unpack(4, packed) }
    }

    @Test fun interruptedArchiveOfRawBlocksPreservesBytesAndRejectsFormatSubstitution() = isolated { dir, store ->
        val input = varyingLevel(SAMPLE_RATE * 30).apply {
            this[0] = Short.MIN_VALUE
            this[1] = Short.MAX_VALUE
            this[lastIndex] = Short.MIN_VALUE
        }
        store.formats.setLegacy(true)
        val id = store.add(input, now, firstFrame = 0)
        store.formats.setLegacy(false)
        val file = dir.resolve("$id.pcm.enc")
        val raw = file.readBytes()
        val backup = store.backupPcm(id, input.size)
        for (point in listOf("verified", "synced", "checked")) {
            assertThrows(IOException::class.java) {
                store.formats.rewrite(lock, id, input.size, false, cutCapable = true, probe = {
                    if (it == point) throw IOException("interrupted")
                })
            }
            assertArrayEquals(raw, file.readBytes())
        }
        assertTrue(store.formats.rewrite(lock, id, input.size, false, cutCapable = true) > 0)
        val packed = file.readBytes()
        assertEquals(5, packed[0].toInt())
        for (v in listOf(2, 3, 4)) {
            file.writeBytes(packed.copyOf().apply { this[0] = v.toByte() })
            assertThrows(CorruptAudioFile::class.java) { store.backupPcm(id, input.size) }
        }
        file.writeBytes(packed)
        assertArrayEquals(backup, store.backupPcm(id, input.size))
        val task = maintenance(store)
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        assertArrayEquals(raw, file.readBytes())
    }

    @Test fun originalCiphertextRegistrationTimestampBackupAndFutureWritesSurviveRollback() = isolated { dir, store ->
        val id = raw(store)
        val file = dir.resolve("$id.pcm.enc")
        val raw = file.readBytes()
        assertEquals(2, raw.first().toInt())
        val digest = file.cutDigest()
        val index = store.indexText()
        check(file.setLastModified(now - 86_400_000L))
        val stamp = file.lastModified()
        val saved = store.formats.rewrite(lock, id, samples.size, false, cutCapable = true)
        assertTrue(saved > 0L)
        assertEquals(raw.size - saved, file.length())
        assertEquals(stamp, file.lastModified())
        assertEquals(index, store.indexText())
        val fresh = open(dir)
        assertEquals(file.cutDigest() to digest, fresh.cutDigests(file))
        assertNotEquals(digest, file.cutDigest())
        assertArrayEquals(pcm, fresh.backupPcm(id, samples.size))
        assertEquals(0L, fresh.formats.rewrite(lock, id, samples.size, false))
        val other = fresh.add(samples, now + 30_000)
        val otherFile = dir.resolve("$other.pcm.enc")
        val otherDigest = fresh.cutDigests(otherFile).second
        assertNotEquals(digest, otherDigest)
        val task = maintenance(fresh)
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        assertArrayEquals(raw, file.readBytes())
        assertEquals(stamp, file.lastModified())
        assertEquals(otherDigest, otherFile.cutDigest())
        val after = open(dir)
        assertArrayEquals(pcm, after.backupPcm(other, samples.size))
        val next = after.add(samples, now + 60_000)
        assertEquals(2, after.versionOf("$next.pcm.enc"))
        runBlocking { maintenance(after).resumePacking() }
        assertEquals(PackedPcm.FLAC, after.versionOf(after.add(samples, now + 90_000) + ".pcm.enc"))
    }

    @Test fun interruptionBeforeAndAfterRenameOrAChangedSourceNeverLosesTheRecording() = isolated { dir, store ->
        val id = raw(store)
        val target = dir.resolve("$id.pcm.enc")
        val old = target.readBytes()
        for (step in listOf("verified", "synced", "checked", "committed")) {
            assertThrows(IOException::class.java) {
                store.formats.rewrite(lock, id, samples.size, false, probe = {
                    if (it == step) throw IOException("interrupted")
                })
            }
            if (step != "committed") assertArrayEquals(old, target.readBytes())
            assertFalse(dir.resolve(".pcm-rewrite").exists())
            assertArrayEquals(pcm, open(dir).backupPcm(id, samples.size))
        }
        dir.resolve(".pcm-rewrite").writeBytes(old.copyOf(1234))
        assertTrue(open(dir).formats.packed(id))
        assertFalse(dir.resolve(".pcm-rewrite").exists())
        val next = raw(store)
        val other = dir.resolve("$next.pcm.enc")
        val replacement = other.readBytes().apply { this[lastIndex]++ }
        assertThrows(IllegalStateException::class.java) {
            store.formats.rewrite(lock, next, samples.size, false, probe = {
                if (it == "verified") other.writeBytes(replacement)
            })
        }
        assertArrayEquals(replacement, other.readBytes())
        val removed = raw(store)
        assertThrows(IllegalStateException::class.java) {
            store.formats.rewrite(lock, removed, samples.size, false, probe = {
                if (it == "verified") store.discard(removed)
            })
        }
        assertFalse(dir.resolve("$removed.pcm.enc").exists())
    }

    @Test fun conversionDefersForCaptureDeletionPlaybackAndModeChanges() = isolated { dir, store ->
        val id = raw(store)
        val original = dir.resolve("$id.pcm.enc").readBytes()
        fun run() = runBlocking { maintenance(store).compact { true } }
        val journal = dir.resolve("daily-pending/$id.enc")
        journal.parentFile!!.mkdirs()
        journal.writeBytes(byteArrayOf(1))
        assertTrue(run())
        check(journal.delete())
        val fence = dir.resolve("segment-pending")
        check(fence.mkdir())
        assertTrue(run())
        check(fence.delete())
        runBlocking { maintenance(store, id).compact { true } }
        assertThrows(AudioFileFormats.Deferred::class.java) {
            store.formats.rewrite(lock, id, samples.size, false, probe = {
                if (it == "verified") store.formats.setLegacy(true)
            })
        }
        assertArrayEquals(original, dir.resolve("$id.pcm.enc").readBytes())
        assertTrue(run())
        store.formats.setLegacy(false)
        assertTrue(run())
        assertTrue(store.formats.packed(id))
        val blocked = maintenance(store, id)
        runBlocking { blocked.restore() }
        assertEquals(RestorePhase.INCOMPLETE, blocked.status.value.phase)
        val retry = maintenance(open(dir))
        runBlocking { retry.load() }
        assertEquals(RestorePhase.INCOMPLETE, retry.status.value.phase)
        runBlocking { retry.restore() }
        assertEquals(RestorePhase.READY, retry.status.value.phase)
        assertArrayEquals(original, dir.resolve("$id.pcm.enc").readBytes())
    }

    @Test fun interruptedFirstWriteDoesNotPermanentlyBlockRollback() = isolated { dir, store ->
        val id = store.add(samples, now)
        val orphan = dir.resolve(UUID.randomUUID().toString() + ".pcm.enc.new").apply { writeBytes(byteArrayOf(4)) }
        val side = dir.resolve("$id.pcm.enc.new").apply { writeBytes(byteArrayOf(4)) }
        val protected = UUID.randomUUID().toString()
        val stage = dir.resolve("$protected.pcm.enc.new").apply { writeBytes(byteArrayOf(4)) }
        val journal = dir.resolve("daily-pending/$protected.enc").apply { parentFile!!.mkdirs(); writeBytes(byteArrayOf(1)) }
        val task = maintenance(store)
        runBlocking { task.restore() }
        assertEquals(RestorePhase.INCOMPLETE, task.status.value.phase)
        assertFalse(orphan.exists())
        assertTrue(side.exists() && stage.exists() && journal.exists())
        check(side.delete() && journal.delete())
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        assertFalse(stage.exists())
        assertArrayEquals(pcm, open(dir).backupPcm(id, samples.size))
    }

    @Test fun failedTranscriptRemainsProtectedFromDeletionButAllowsLosslessRollback() = isolated { dir, store ->
        val id = store.add(samples, now)
        val scene = UUID.randomUUID().toString()
        val clip = store.clips().single().put("conversation", scene)
        store.save(clip)
        val statuses = mapOf(scene to ManualTranscriptionStatus.FAILED,
            "active" to ManualTranscriptionStatus.RUNNING, "waiting" to ManualTranscriptionStatus.QUEUED)
        assertTrue(scene in protectedConversations(statuses, emptySet(), forPacking = false))
        val busy = protectedConversations(statuses, setOf("deleting"), forPacking = true)
        assertEquals(setOf("active", "waiting", "deleting"), busy)
        val task = AudioPacking(store, lock, {}, {}, { false }) { AudioCleanupProtection(busyConversations = busy) }
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        assertArrayEquals(pcm, open(dir).backupPcm(id, samples.size))
    }

    @Test fun lowSpaceTamperingAndPartialAtomicCopiesNeverReportACompletedRestore() = isolated { dir, store ->
        val id = store.add(samples, now)
        val file = dir.resolve("$id.pcm.enc")
        val packed = file.readBytes()
        val lowSpaceDir = object : File(dir.path) {
            override fun getUsableSpace() = 1L
        }
        val blocked = maintenance(open(lowSpaceDir))
        runBlocking { blocked.restore() }
        assertEquals(RestorePhase.SPACE, blocked.status.value.phase)
        assertArrayEquals(packed, file.readBytes())
        val task = maintenance(store)
        for (damaged in listOf(packed.copyOf().apply { this[0] = 2 },
            packed.copyOf().apply { this[lastIndex]++ }, packed.copyOf(packed.size - 1))) {
            file.writeBytes(damaged)
            runBlocking { task.restore() }
            assertEquals(RestorePhase.INCOMPLETE, task.status.value.phase)
            assertArrayEquals(damaged, file.readBytes())
        }
        file.writeBytes(packed)
        val side = dir.resolve(file.name + ".bak")
        side.writeBytes(packed)
        runBlocking { task.restore() }
        assertEquals(RestorePhase.INCOMPLETE, task.status.value.phase)
        assertArrayEquals(packed, side.readBytes())
        check(side.delete())
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        assertArrayEquals(pcm, open(dir).backupPcm(id, samples.size))
    }

    @Test fun incompleteBatchesResumeSkipNoiseAndCheckEveryFileIncludingUnindexedRecordings() = isolated { dir, store ->
        store.formats.setLegacy(true)
        val clips = List(15) { store.add(samples.copyOf(SAMPLE_RATE), now + it * 1000) }
        val copies = clips.associateWith { dir.resolve("$it.pcm.enc").readBytes() }
        store.formats.setLegacy(false)
        val random = java.util.Random(1234)
        val noise = ShortArray(2 * SAMPLE_RATE) { random.nextInt().toShort() }
        val noisy = store.add(noise, now + 20_000)
        assertEquals(2, store.versionOf("$noisy.pcm.enc"))
        val oldNoise = dir.resolve("$noisy.pcm.enc").readBytes()
        val task = maintenance(store)
        var budget = 14
        runBlocking { assertFalse(task.compact { --budget > 0 }) }
        assertTrue(clips.count { store.formats.packed(it) } in 1..14)
        runBlocking { assertTrue(maintenance(open(dir)).compact { true }) }
        assertTrue(clips.all { store.formats.packed(it) })
        assertArrayEquals(oldNoise, dir.resolve("$noisy.pcm.enc").readBytes())
        val orphan = UUID.randomUUID().toString()
        store.writeLegacy("$orphan.pcm.enc", pcm)
        assertTrue(store.formats.packed(orphan))
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        assertFalse(store.formats.packed(orphan))
        for ((id, original) in copies) assertArrayEquals(original, dir.resolve("$id.pcm.enc").readBytes())
        assertArrayEquals(oldNoise, dir.resolve("$noisy.pcm.enc").readBytes())
    }

    @Test fun onlyUnindexedPackedAudioStillOffersAndCompletesRestore() = isolated { dir, store ->
        val id = UUID.randomUUID().toString()
        store.writeLegacy("$id.pcm.enc", pcm)
        val fresh = open(dir)
        val task = maintenance(fresh)
        runBlocking { task.load() }
        assertEquals(RestorePhase.NORMAL, task.status.value.phase)
        assertTrue(fresh.formats.packed(id))
        val usage = AudioQueries(fresh, AudioLedger(fresh), { 0 }).storageUsage()
        assertEquals(0, usage.clips)
        assertFalse(usage.packedModels)
        assertTrue(usage.canRestore)
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        val restored = open(dir)
        assertEquals(2, restored.formats.format(id))
        assertArrayEquals(FloatArray(samples.size) { samples[it] / 32768f }, restored.pcm(id), 0f)
        assertTrue(restored.clips().isEmpty())
    }

    @Test fun oldKeystoreAndDeflateFilesRemainReadableAndRestoreToCompatibleVersions() = isolated { dir, store ->
        val first = store.add(samples, now)
        val third = store.add(samples, now + 30_000)
        store.writeVersion1("$first.pcm.enc", pcm)
        store.writeVersion3("$third.pcm.enc", pcm)
        val reopened = open(dir)
        for (id in listOf(first, third)) assertArrayEquals(pcm, reopened.backupPcm(id, samples.size))
        val task = maintenance(reopened)
        runBlocking { task.compact { true } }
        assertEquals(PackedPcm.FLAC, reopened.versionOf("$first.pcm.enc"))
        assertEquals(3, reopened.versionOf("$third.pcm.enc"))
        runBlocking { task.restore() }
        assertEquals(RestorePhase.READY, task.status.value.phase)
        val restored = open(dir)
        for (id in listOf(first, third)) {
            assertEquals(2, restored.versionOf("$id.pcm.enc"))
            assertArrayEquals(pcm, restored.backupPcm(id, samples.size))
        }
    }

    @Test fun queuedCaptureGetsPriorityAndAShortWriteCannotReplaceTheSource() = isolated { dir, store ->
        val id = raw(store)
        val original = dir.resolve("$id.pcm.enc").readBytes()
        val pending = PendingAudioWrites()
        val task = AudioPacking(store, lock, {}, {}, { pending.hasPendingWrites }) { AudioCleanupProtection() }
        pending.queued("fixture", now, 0)
        runBlocking { assertFalse(task.compact { true }) }
        assertArrayEquals(original, dir.resolve("$id.pcm.enc").readBytes())
        pending.completed("fixture", now, 0)
        assertThrows(IllegalStateException::class.java) {
            store.formats.rewrite(lock, id, samples.size, false, probe = {
                if (it == "synced") dir.resolve(".pcm-rewrite").writeBytes(byteArrayOf(1))
            })
        }
        assertFalse(dir.resolve(".pcm-rewrite").exists())
        assertArrayEquals(original, dir.resolve("$id.pcm.enc").readBytes())
        runBlocking { assertTrue(task.compact { true }) }
        assertTrue(store.formats.packed(id))
    }
}
