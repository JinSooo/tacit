package top.jinso.tacit.audio

import android.os.Build
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import top.jinso.tacit.TacitApp
import top.jinso.tacit.backup.CloudAccount
import top.jinso.tacit.backup.CloudFailure
import top.jinso.tacit.backup.CloudIssue
import top.jinso.tacit.backup.PhoneBackup
import top.jinso.tacit.backup.PhoneBackupService
import top.jinso.tacit.backup.PhoneProfile
import top.jinso.tacit.backup.PhoneStorage
import top.jinso.tacit.backup.Provider
import top.jinso.tacit.backup.RemoteBytes
import top.jinso.tacit.backup.newPhoneBackupKey
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.ReviewedRecordDeletion
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.syncExplicitCleanup
import java.io.File
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit.SECONDS

/** Only the disposable emulator APK can exercise the real controller's destructive entry points. */
class AudioDeletionRecoveryDeviceTest {
    private fun emptyTestApp(): TacitApp {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
        assumeTrue(Build.HARDWARE == "ranchu" && app.packageName.startsWith("top.jinso.tacit.testclear."))
        val runtime = AudioRuntime.get(app)
        val vault = app.vault
        runtime.requireInitialized()
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(app))
        check(vault.localConversationRecords().isEmpty() && vault.pendingActivityAudio().isEmpty())
        check(runtime.store.clips().isEmpty() && runtime.store.speakers().isEmpty())
        check(app.vault.syncConnection() == null)
        return app
    }

    @Test fun clearingHistoryInterruptsCallsWithoutRevokingAnExistingChoiceOrCreatingANewOne() {
        assumeTrue(Build.VERSION.SDK_INT >= 34)
        val app = emptyTestApp()
        val audio = AudioController(app)
        val window = PhoneTrial.window
        val owner = Any()
        val selected = CallApp("test.room", 10012, "Meeting", 1L)
        check(!CallReminder(app).needed.value)
        fun connect(): TrialWindow.Attempt {
            val attempt = checkNotNull(window.begin(owner, apps = listOf(selected)) {})
            check(window.arm(attempt) && window.claim(owner) === attempt)
            return attempt
        }
        try {
            val first = connect()
            audio.clearAudio().get(10, SECONDS)
            assertFalse(window.ready(first))
            assertFalse(CallReminder(app).needed.value)
            val active = connect()
            check(window.ready(active) && window.startCall(active))
            val expected = CallChoice.from(listOf(selected)).installations
            assertEquals(expected, CallReminder(app).waiting.value?.installations)
            audio.clearAudio().get(10, SECONDS)
            assertFalse(window.active(active))
            assertEquals(expected, CallReminder(app).waiting.value?.installations)
            assertEquals(expected, CallTrial.reminder?.waiting?.value?.installations)
            val reconnect = connect()
            audio.clearAudio().get(10, SECONDS)
            assertFalse(window.ready(reconnect))
            assertEquals(expected, CallReminder(app).waiting.value?.installations)
            audio.stop()
            assertFalse(CallReminder(app).needed.value)
            audio.clearAudio().get(10, SECONDS)
            assertNull(CallReminder(app).waiting.value)
        } finally {
            CallTrial.stopAll()
        }
    }

    @Test fun aNewClipBetweenConfirmationAndTheWorkerCannotBeDeletedByTheOldRequest() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val audio = AudioController(app)
        val store = runtime.store
        val scene = UUID.randomUUID().toString()
        val start = System.currentTimeMillis() - 80_000
        fun append(at: Long, level: Short) = synchronized(runtime.lock) {
            val id = store.add(ShortArray(SAMPLE_RATE) { level }, at)
            val row = org.json.JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", "v")
            val clip = store.clip(id)!!.put("analyzed", true).put("conversation", scene)
                .put("utterances", org.json.JSONArray().put(row))
            store.save(clip)
            id
        }
        val gate = CountDownLatch(1)
        try {
            synchronized(runtime.lock) { store.addConversation(org.json.JSONObject().put("id", scene)) }
            val first = append(start, 41)
            val request = mutableSetOf(first)
            runtime.submit { check(gate.await(10, SECONDS)) }
            val result = audio.deleteConversationAudio(scene, request)
            val later = append(start + 20_000, 73)
            request.add(later)
            gate.countDown()
            assertEquals(DeleteConversationAudioResult.CHANGED, result.get(10, SECONDS))
            assertFalse(scene in runtime.cleanupProtection().busyConversations)
            synchronized(runtime.lock) {
                assertArrayEquals(FloatArray(SAMPLE_RATE) { 41 / 32768f }, store.pcm(first), 0f)
                assertArrayEquals(FloatArray(SAMPLE_RATE) { 73 / 32768f }, store.pcm(later), 0f)
                assertFalse(store.conversationDeletePending)
            }
            assertEquals(DeleteConversationAudioResult.DELETED,
                audio.deleteConversationAudio(scene, setOf(later, first)).get(10, SECONDS))
            synchronized(runtime.lock) {
                assertFalse(store.hasStoredPcm(first) || store.hasStoredPcm(later))
                assertFalse(store.conversationDeletePending)
            }
        } finally {
            gate.countDown()
            synchronized(runtime.lock) { store.deleteBetween(start, start + 30_000) }
        }
    }

    @Test fun savingAShorterRetentionKeepsTheListAndShowsUnfinishedExpiryUntilRetry() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val store = runtime.store
        val audio = AudioController(app)
        val previous = app.prefs.retentionDays
        val now = System.currentTimeMillis()
        val id = UUID.randomUUID().toString()
        val stage = File(app.noBackupFilesDir, "audio/$id.pcm.enc.new")
        val hold = stage.resolve("hold")
        try {
            app.prefs.retentionDays = 14
            val fresh = synchronized(runtime.lock) {
                store.add(ShortArray(SAMPLE_RATE) { 5 }, now - 10 * 86_400_000L, id = id)
                check(stage.mkdir() && hold.createNewFile())
                store.add(ShortArray(SAMPLE_RATE) { 7 }, now - 6000)
            }
            assertEquals(1, audio.saveLocalRetention(7).get(10, SECONDS))
            assertEquals(0, audio.saveLocalRetention(7, 1).get(10, SECONDS))
            val (days, usage) = audio.retentionSettings().get(10, SECONDS)
            assertEquals(7, days)
            assertTrue(usage.journalCleanupPending)
            assertEquals(1, usage.storedClips)
            audio.timelineAudio().get(10, SECONDS)
            check(hold.delete())
            assertFalse(audio.retentionSettings().get(10, SECONDS).second.journalCleanupPending)
            synchronized(runtime.lock) {
                assertFalse(stage.exists() || store.hasStoredPcm(id))
                assertArrayEquals(FloatArray(SAMPLE_RATE) { 7 / 32768f }, store.pcm(fresh), 0f)
            }
        } finally {
            hold.delete()
            app.prefs.retentionDays = previous
            audio.clearAudio().get(10, SECONDS)
        }
    }

    @Test fun retryingOneDeletionCannotAcceptASecondRequestOrRemoveItsRecording() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val store = runtime.store
        val audio = AudioController(app)
        fun add(at: Long, value: Short) = synchronized(runtime.lock) {
            val id = store.add(ShortArray(SAMPLE_RATE) { value }, at)
            val row = org.json.JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", "v")
            store.addConversation(org.json.JSONObject().put("id", id))
            store.save(store.clip(id)!!.put("analyzed", true).put("conversation", id)
                .put("utterances", org.json.JSONArray().put(row)))
            id
        }
        val now = System.currentTimeMillis()
        val first = add(now - 60_000, 21)
        val second = add(now - 12_000, 89)
        val blocked = File(app.noBackupFilesDir, "audio/daily-pending/$first.enc.new")
        val hold = blocked.resolve("hold")
        fun delete(id: String) = audio.deleteConversationAudio(id, setOf(id)).get(10, SECONDS)
        val backup = PhoneBackupService(app)
        try {
            check(blocked.mkdirs() && hold.createNewFile())
            assertEquals(DeleteConversationAudioResult.CLEANUP_PENDING, delete(first))
            assertEquals(DeleteConversationAudioResult.PREVIOUS_PENDING, delete(second))
            val failure = assertThrows(CloudFailure::class.java) { runBlocking { backup.estimate(null) } }
            assertEquals(CloudIssue.AUDIO_CLEANUP, failure.issue)
            assertTrue(runBlocking { audio.backupCleanup().first().pending })
            check(hold.delete())
            audio.retryClear().get(10, SECONDS)
            assertFalse(runBlocking { audio.backupCleanup().first().pending })
            assertTrue(runBlocking { backup.estimate(null) }.upload > 0)
            synchronized(runtime.lock) {
                assertFalse(store.conversationDeletePending || store.hasStoredPcm(first))
                assertArrayEquals(FloatArray(SAMPLE_RATE) { 89 / 32768f }, store.pcm(second), 0f)
                assertEquals(listOf(second), AudioLedger(store).listConversations().single().untranscribedClipIds)
            }
            assertEquals(DeleteConversationAudioResult.DELETED, delete(second))
            synchronized(runtime.lock) { assertFalse(store.hasStoredPcm(second)) }
        } finally {
            hold.delete()
            blocked.delete()
            audio.retryClear().get(10, SECONDS)
            audio.clearAudio().get(10, SECONDS)
        }
    }

    private class TestBackup(private val app: TacitApp, val onLookup: (String) -> Unit = {}) : PhoneStorage {
        private val target = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "test",
            UUID.randomUUID().toString()), newPhoneBackupKey())
        private val objects = mutableMapOf<String, ByteArray>()
        private val service = PhoneBackupService(app) { this }
        init { check(app.vault.backupProfile() == null) }

        override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
            check(!Thread.holdsLock(AudioRuntime.get(app).lock))
            onLookup(name)
            return objects[name]?.let { RemoteBytes(it) }
        }
        override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) { objects[name] = bytes }
        override fun delete(name: String, tag: String, version: String?) = error("No cloud cleanup")

        fun assertBlocked() {
            val error = assertThrows(CloudFailure::class.java) { runBlocking { service.backUp(target) } }
            assertEquals(CloudIssue.AUDIO_CLEANUP, error.issue)
            assertUnpublished()
        }

        fun assertInterrupted(beforePcm: Boolean) {
            assertThrows(PhoneArchiveChanged::class.java) { runBlocking { service.backUp(target) } }
            assertUnpublished(beforePcm)
        }

        private fun assertUnpublished(beforePcm: Boolean = true) {
            assertNull(service.profile())
            assertTrue(objects.keys.none { it.endsWith("-index") || "-point-" in it })
            assertEquals(beforePcm, objects.keys.none { "-pcm-" in it })
        }

        fun assertBacksUpOnly(expected: ShortArray) {
            val point = runBlocking { checkNotNull(service.backUp(target)) }
            assertEquals(1, point.clips)
            val out = java.io.ByteArrayOutputStream()
            PhoneBackup(this, target.key).use {
                it.exportAudio(app.cacheDir, point, app.vault::backupEpoch) { out }
            }
            java.util.zip.ZipInputStream(out.toByteArray().inputStream()).use {
                assertNotNull(it.nextEntry)
                val wav = it.readBytes()
                assertEquals(44 + expected.size * 2, wav.size)
                val samples = ShortArray(expected.size)
                java.nio.ByteBuffer.wrap(wav, 44, wav.size - 44).order(java.nio.ByteOrder.LITTLE_ENDIAN)
                    .asShortBuffer().get(samples)
                assertArrayEquals(expected, samples)
                assertNull(it.nextEntry)
            }
        }

        fun close() = runBlocking { service.stop() }
    }

    @Test fun aCleanupReceivedDuringCloudLookupBlocksThePcmWriteBeforePublication() =
        interruptedOnLookup("-pcm-")

    @Test fun aCleanupReceivedAfterThePcmWriteStillBlocksTheRecoveryPoint() =
        interruptedOnLookup("-point-")

    private fun interruptedOnLookup(kind: String) {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val stamp = System.currentTimeMillis() - 2000
        val id = synchronized(runtime.lock) { runtime.store.add(ShortArray(SAMPLE_RATE) { 91 }, stamp) }
        val refs = setOf(app.vault.audioSourceRef(id))
        var requested = false
        val backup = TestBackup(app) { name ->
            if (kind in name && !requested) {
                requested = true
                app.vault.receiveExplicitAudio("hub", null, refs)
            }
        }
        try {
            backup.assertInterrupted(beforePcm = kind == "-pcm-")
            assertTrue(requested)
        } finally {
            backup.close()
            runtime.applyExplicitCleanup(null, refs)
            synchronized(runtime.lock) { runtime.store.deleteBetween(stamp, stamp + 2000) }
        }
    }

    @Test fun uncertainOldPurgeCannotBeAcknowledgedOrExportedUntilTheOriginalIsGone() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val vault = app.vault
        val store = runtime.store
        val now = System.currentTimeMillis()
        val sent = now - 180_000
        val requested = sent + 120_000
        val wire = java.time.Instant.ofEpochMilli(requested).toString()
        val hub = UUID.randomUUID().toString()
        val retained = ShortArray(SAMPLE_RATE) { 101 }
        fun add(value: ShortArray, at: Long) = synchronized(runtime.lock) { store.add(value, at) }
        val earlier = add(ShortArray(SAMPLE_RATE) { 11 }, sent - 8000)
        val uncertain = add(ShortArray(SAMPLE_RATE) { 67 }, sent + 60_000)
        val later = add(retained, requested)
        val backup = TestBackup(app)
        var acknowledgements = 0
        fun poll() = runBlocking {
            syncExplicitCleanup(send = { op, body ->
                when (op) {
                    "audio.sync" -> JSONObject().put("purge_before", wire).put("delete_conversations", JSONArray())
                    "audio.sync.ack" -> {
                        assertEquals(wire, body.getString("purged_at"))
                        acknowledgements++
                        JSONObject().put("acknowledged", true)
                    }
                    else -> error(op)
                }
            }, receive = { time, refs -> vault.receiveExplicitAudio(hub, time, refs) },
                apply = runtime::applyExplicitCleanup)
        }
        try {
            vault.receiveExplicitAudio(hub, requested, emptySet(), now, AudioPoll.LEGACY)
            repeat(2) {
                poll()
                assertEquals(0, acknowledgements)
                assertEquals(requested, vault.pendingExplicitAudio()!!.before)
                assertEquals(BackupCleanup(true, (sent - 8000) until requested), runtime.backupCleanup())
                synchronized(runtime.lock) {
                    assertArrayEquals(FloatArray(SAMPLE_RATE) { 11 / 32768f }, store.pcm(earlier), 0f)
                    assertArrayEquals(FloatArray(SAMPLE_RATE) { 67 / 32768f }, store.pcm(uncertain), 0f)
                    assertTrue(store.hasStoredPcm(later))
                }
                backup.assertBlocked()
            }
            // A prior direct receipt could predate the old relay send. No generated
            // cutoff can delete this earlier recording, even after a partial cleanup.
            synchronized(runtime.lock) { assertTrue(store.deleteBetween(sent, requested)) }
            poll()
            assertEquals(0, acknowledgements)
            assertTrue(store.hasStoredPcm(earlier))
            // A recorder holding the last affected samples must also prevent a premature ACK.
            runtime.reserveCapture(runtime.generation, sent).use {
                synchronized(runtime.lock) { assertTrue(store.deleteBetween(sent - 8000, sent)) }
                poll()
                assertEquals(0, acknowledgements)
            }
            runtime.reserveCapture(runtime.generation, requested).use { poll() }
            assertEquals(1, acknowledgements)
            assertNull(vault.pendingExplicitAudio())
            assertEquals(BackupCleanup(false), runtime.backupCleanup())
            backup.assertBacksUpOnly(retained)
        } finally {
            backup.close()
            vault.finishExplicitAudio(requested, emptySet())
            AudioController(app).clearAudio().get(10, SECONDS)
        }
    }

    @Test fun delayedRelayCleanupKeepsTheLiveMicrophoneAndCallTailAfterFirstReceipt() {
        val app = emptyTestApp()
        val audio = AudioController(app)
        val runtime = AudioRuntime.get(app)
        val hub = UUID.randomUUID().toString()
        val enabled = app.prefs.enabled(Sources.AUDIO)
        val token = runtime.generation
        // Older than all other simulated captures in this process.
        val start = System.currentTimeMillis() - 2 * 3_600_000L
        val arrival = start + 10_000
        val requested = arrival + 120_000
        val samples = ShortArray(SAMPLE_RATE * 30) { (it % 241 + 11).toShort() }
        val call = CallRun(CallApp("test.live", 10021, "Meeting", 2), start = start)
        try {
            app.prefs.setEnabled(Sources.AUDIO, true)
            val mic = runtime.reserveCapture(token, start)
            val meeting = runtime.reserveCapture(token, start)
            val buffer = runtime.dailyBuffer(token) { mic }
            try {
                buffer.append(samples, SAMPLE_RATE * 10, arrival)
                buffer.checkpoint()
                // Recognition can own the store when the authenticated response arrives.
                // Waiting for that lock would move the cutoff into our next twenty seconds.
                val receipt = synchronized(runtime.lock) {
                    CompletableFuture.supplyAsync {
                        runtime.receiveExplicitCleanup(hub, requested, emptySet(), AudioPoll.LIVE) { arrival }
                    }.get(3, SECONDS)
                }
                assertEquals(arrival, checkNotNull(receipt).before)
                // A failed mailbox DELETE delays application until both inputs have sealed.
                buffer.append(samples.copyOfRange(SAMPLE_RATE * 10, samples.size), SAMPLE_RATE * 20, start + 30_000)
                buffer.checkpoint()
                buffer.finish()
                runtime.captured(samples, start, token, call.id, meeting, final = true, firstFrame = 0, call = call)
                runtime.submit { Unit }.get(10, SECONDS)
            } finally {
                buffer.discard()
                mic.close()
                meeting.close()
            }
            val retry = runtime.receiveExplicitCleanup(hub, requested, emptySet(), AudioPoll.CACHED) { start + 40_000 }
            runtime.applyExplicitCleanup(retry, emptySet())
            assertNull(app.vault.pendingExplicitAudio())
            synchronized(runtime.lock) {
                val clips = runtime.store.clips().associateBy { it.getString("captureRun") }
                assertEquals(2, clips.size)
                assertTrue(clips.getValue(call.id).automaticCall())
                assertEquals(1, clips.values.count { !it.automaticCall() })
                val expected = FloatArray(20 * SAMPLE_RATE) { samples[it + 10 * SAMPLE_RATE] / 32768f }
                for (clip in clips.values) {
                    assertEquals(arrival, clip.getLong("start"))
                    assertEquals(start + 30_000, clip.audioEnd())
                    assertEquals(10L * SAMPLE_RATE, clip.getLong("cutFirst"))
                    assertArrayEquals(expected, runtime.store.pcm(clip.audioClipId()), 0f)
                }
            }
        } finally {
            app.vault.finishExplicitAudio(requested, emptySet())
            app.prefs.setEnabled(Sources.AUDIO, enabled)
            audio.clearAudio().get(10, SECONDS)
        }
    }

    @Test fun retryingACommittedClearRetiresOnlyRequestsCoveredByItsInventory() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val vault = app.vault
        val controller = AudioController(app)
        val now = System.currentTimeMillis()
        val id = synchronized(runtime.lock) { runtime.store.add(ShortArray(SAMPLE_RATE) { 63 }, now - 9000) }
        val old = setOf(vault.audioSourceRef(id))
        val newer = setOf(vault.audioSourceRef(UUID.randomUUID().toString()))
        val checkpoint = File(app.noBackupFilesDir, "audio/clear.checkpoint")
        try {
            vault.receiveExplicitAudio("fixture", now - 7000, old)
            check(checkpoint.mkdir())
            assertThrows(java.util.concurrent.ExecutionException::class.java) { controller.clearAudio().get(10, SECONDS) }
            assertTrue(synchronized(runtime.lock) { runtime.store.clearPending })
            assertEquals(old, vault.pendingExplicitAudio()!!.refs)
            vault.receiveExplicitAudio("fixture", now - 2000, newer)
            check(checkpoint.delete())
            controller.retryClear().get(10, SECONDS)
            assertFalse(synchronized(runtime.lock) { runtime.store.clearPending })
            val remaining = checkNotNull(vault.pendingExplicitAudio())
            assertEquals(now - 2000, remaining.before)
            assertEquals(newer, remaining.refs)
        } finally {
            if (checkpoint.isDirectory) check(checkpoint.delete())
            controller.retryClear().get(10, SECONDS)
            vault.finishExplicitAudio(now, old + newer)
            controller.clearAudio().get(10, SECONDS)
        }
    }

    @Test fun aCompletedFullClearRetiresAVoiceRequestEvenAfterDisconnection() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val vault = app.vault
        val controller = AudioController(app)
        val id = synchronized(runtime.lock) { runtime.store.add(ShortArray(SAMPLE_RATE) { 82 }, System.currentTimeMillis() - 8000) }
        val refs = setOf(vault.audioSourceRef(id))
        val orphan = File(app.noBackupFilesDir, "audio/${UUID.randomUUID()}.pcm.enc")
        try {
            vault.receiveExplicitAudio("hub", null, refs)
            assertTrue(runtime.explicitCleanupAffectsBackup())
            controller.clearAudio().get(10, SECONDS)
            synchronized(runtime.lock) {
                runtime.store.add(ShortArray(SAMPLE_RATE) { 49 }, System.currentTimeMillis() - 2000)
                runtime.store.writeLegacy(orphan.name, ByteArray(SAMPLE_RATE * 2) { 11 })
                runtime.store.sweep()
            }
            assertNull(vault.pendingExplicitAudio())
            assertTrue(runBlocking { PhoneBackupService(app).estimate(null) }.upload > 0)
        } finally {
            synchronized(runtime.lock) { runtime.store.removeAtomic(orphan) }
            vault.finishExplicitAudio(null, refs)
            controller.clearAudio().get(10, SECONDS)
        }
    }

    @Test fun anExpiredOwnerStillHoldsTheStartOfTheNextRecordingOutOfCloudBackups() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val store = runtime.store
        val owner = UUID.randomUUID().toString()
        val next = UUID.randomUUID().toString()
        val stamp = System.currentTimeMillis() - 8000
        val refs = setOf(app.vault.audioSourceRef(owner))
        val backup = TestBackup(app)
        try {
            synchronized(runtime.lock) {
                store.addConversation(JSONObject().put("id", "scene").put("labels", JSONObject().put("v", 1)))
                store.add(ShortArray(2 * SAMPLE_RATE) { 42 }, stamp, captureRun = "run", id = owner)
                store.add(ShortArray(3 * SAMPLE_RATE) { if (it < SAMPLE_RATE) 43 else 64 }, stamp + 2000, captureRun = "run", id = next)
                for (id in listOf(owner, next)) {
                    val row = JSONObject().put("start", if (id == owner) SAMPLE_RATE else 3 * SAMPLE_RATE / 2)
                        .put("length", SAMPLE_RATE).put("speaker", "v").put("text", if (id == owner) "蓝帆" else "白云")
                    val clip = store.clip(id)!!.put("analyzed", true).put("conversation", "scene")
                        .put("utterances", JSONArray().put(row))
                    if (id == owner) row.put("nextAudio", AudioContinuation(next, SAMPLE_RATE).json())
                    else clip.put("previousAudio", AudioContinuation(owner, SAMPLE_RATE).json())
                    AudioLedger(store).persistTranscript(clip, "record-$id")
                    row.remove("text")
                    store.save(clip)
                }
                store.prune(1, stamp + 2000 + 86_400_000)
                assertFalse(store.hasStoredPcm(owner))
                assertTrue(store.hasStoredPcm(next))
            }
            app.vault.receiveExplicitAudio("hub", null, refs)
            backup.assertBlocked()
            runtime.applyExplicitCleanup(null, refs)
            val expected = ShortArray(3 * SAMPLE_RATE) { if (it < SAMPLE_RATE) 0 else 64 }
            backup.assertBacksUpOnly(expected)
            synchronized(runtime.lock) {
                assertArrayEquals(FloatArray(expected.size) { expected[it] / 32768f }, store.pcm(next), 0f)
            }
        } finally {
            backup.close()
            app.vault.finishExplicitAudio(null, refs)
            synchronized(runtime.lock) { store.deleteBetween(stamp - 1000, stamp + 7000) }
        }
    }

    @Test fun anOrphanInExplicitCleanupCannotLeaveAnotherRequestedRecordingAvailableForNewBackup() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val store = runtime.store
        val now = System.currentTimeMillis()
        val orphanId = UUID.randomUUID().toString()
        val orphan = File(app.noBackupFilesDir, "audio/$orphanId.pcm.enc")
        val selected = UUID.randomUUID().toString()
        val good = UUID.randomUUID().toString()
        val requests = setOf(app.vault.audioSourceRef(orphanId), app.vault.audioSourceRef(selected))
        val backup = TestBackup(app)
        val kept = ShortArray(SAMPLE_RATE) { 521 }
        try {
            synchronized(runtime.lock) {
                store.add(ShortArray(SAMPLE_RATE) { 311 }, now - 4000, id = selected)
                store.add(kept, now - 2000, id = good)
                store.writeLegacy(orphan.name, ByteArray(SAMPLE_RATE * 2) { 11 })
                store.sweep()
                check(store.hasStoredPcm(selected) && store.hasStoredPcm(good) && orphan.isFile)
            }
            assertTrue(runBlocking { PhoneBackupService(app).estimate(null) }.upload > 0)
            app.vault.receiveExplicitAudio("hub", null, requests)
            assertThrows(UnknownAudioRange::class.java) { runtime.applyExplicitCleanup(null, requests) }
            assertTrue(orphan.isFile)
            backup.assertBlocked()
            assertTrue(runBlocking { AudioController(app).backupCleanup().first().pending })
            synchronized(runtime.lock) { store.removeAtomic(orphan) }
            runtime.applyExplicitCleanup(null, requests)
            assertFalse(runBlocking { AudioController(app).backupCleanup().first().pending })
            backup.assertBacksUpOnly(kept)
            synchronized(runtime.lock) {
                assertFalse(store.hasStoredPcm(selected))
                assertArrayEquals(FloatArray(SAMPLE_RATE) { 521 / 32768f }, store.pcm(good), 0f)
            }
        } finally {
            backup.close()
            synchronized(runtime.lock) { store.removeAtomic(orphan) }
            runtime.applyExplicitCleanup(null, requests)
            synchronized(runtime.lock) { store.deleteBetween(now - 5000, now) }
        }
    }

    @Test fun interruptedFirstCloudBackupCanBeWithdrawnWithoutTurningOnDailyBackups() {
        val app = emptyTestApp()
        check(app.vault.backupProfile() == null)
        val runtime = AudioRuntime.get(app)
        val target = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "synthetic",
            UUID.randomUUID().toString()), newPhoneBackupKey())
        val objects = mutableMapOf<String, ByteArray>()
        var lostReply = false
        val cloud = object : PhoneStorage {
            override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
                check(!Thread.holdsLock(runtime.lock))
                if (lostReply) throw CloudFailure(CloudIssue.OFFLINE)
                return objects[name]?.let { RemoteBytes(it) }
            }
            override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
                check(!Thread.holdsLock(runtime.lock))
                if (name.endsWith("-index") && create) lostReply = true
                objects[name] = bytes
            }
            override fun delete(name: String, tag: String, version: String?) = error("No cloud cleanup")
        }
        fun service() = PhoneBackupService(app) { cloud }
        synchronized(runtime.lock) {
            runtime.store.add(ShortArray(SAMPLE_RATE) { (it % 200).toShort() }, System.currentTimeMillis() - 5000)
        }
        try {
            val failed = assertThrows(CloudFailure::class.java) { runBlocking { service().backUp(target) } }
            assertEquals(CloudIssue.OFFLINE, failed.issue)
            assertNull(service().profile())
            lostReply = false
            PhoneBackup(cloud, target.key).use { assertEquals(1, it.points().single().clips) }
            val interrupted = runBlocking { service().list(target.account, target.key) }
            assertTrue(interrupted.points.isEmpty())
            runBlocking { service().withdrawUnconfirmed(target.account, target.key, checkNotNull(interrupted.interruptedIndex)) }
            assertNull(service().profile())
            PhoneBackup(cloud, target.key).use { assertTrue(it.points().isEmpty()) }
            val (index, empty) = objects.filterKeys { it.endsWith("-index") }.entries.single()
            val saved = runBlocking { checkNotNull(service().backUp(target)) }
            assertEquals(saved.time, checkNotNull(service().profile()).last)
            assertEquals(listOf(saved), runBlocking { service().list(target.account, target.key) }.points)

            // The index was revoked, but the confirmation did not reach the phone.
            val profile = checkNotNull(service().profile())
            objects[index] = empty
            assertEquals(0, runBlocking { service().estimate(profile) }.versions)
            assertEquals(0L, checkNotNull(service().profile()).last)
        } finally {
            runBlocking { service().stop() }
            AudioController(app).clearAudio().get(10, SECONDS)
        }
    }

    @Test fun detailDeletionWaitsForAReviewedCommitAndErasesOnlyTheSelectedRecording() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val audio = AudioController(app)
        val vault = app.vault
        val store = runtime.store
        val at = System.currentTimeMillis() - 3_600_000
        fun add(start: Long, sample: Short): Pair<String, String> {
            val clip = synchronized(runtime.lock) { store.add(ShortArray(SAMPLE_RATE) { sample }, start) }
            val id = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "布景", "我：灯光调整完了。", start, start + 1000,
                sourceRef = "audio:$clip", method = "asr"), ZoneOffset.UTC, localOnlyAudio = true))
            return id to clip
        }
        val (root, clip) = add(at, 57)
        val (kept, other) = add(at + 60_000, 83)
        val before = synchronized(runtime.lock) { store.backupPcm(other, SAMPLE_RATE) }
        fun review(id: String) = ReviewedRecordDeletion(id, Sources.AUDIO, vault.deletionImpact(setOf(id)))
        var withdrawn = emptySet<String>()
        val stale = review(root)
        val edit = checkNotNull(vault.ingest(Draft(Sources.CORRECTION, "修正", "我：灯光检查完了。",
            corrects = root, method = "manual")))
        assertNull(audio.deleteAudioRecord(stale) { withdrawn = it }.get(10, SECONDS))
        assertTrue(withdrawn.isEmpty())
        assertTrue(synchronized(runtime.lock) { store.hasStoredPcm(clip) })
        assertTrue(vault.pendingActivityAudio().isEmpty())
        assertEquals(RecordDeletionResult(2), audio.deleteAudioRecord(review(root)) { withdrawn = it }.get(10, SECONDS))
        assertEquals(setOf(root, edit), withdrawn)
        assertNull(vault.get(root))
        assertNotNull(vault.get(kept))
        assertTrue(vault.pendingActivityAudio().isEmpty())
        synchronized(runtime.lock) {
            assertFalse(store.hasStoredPcm(clip))
            assertArrayEquals(before, store.backupPcm(other, SAMPLE_RATE))
        }
        assertEquals(RecordDeletionResult(1), audio.deleteAudioRecord(review(kept)) {}.get(10, SECONDS))
    }

    @Test fun detailDeletionReportsMissingAudioBoundariesUntilRecovery() {
        val app = emptyTestApp()
        val audio = AudioController(app)
        val runtime = AudioRuntime.get(app)
        val vault = app.vault
        val id = UUID.randomUUID().toString()
        val file = File(app.noBackupFilesDir, "audio/$id.pcm.enc")
        val at = System.currentTimeMillis() - 3_600_000L
        val record = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "灯光", "我：换暖光。", at, at + 1000,
            sourceRef = "audio:$id", method = "asr"), ZoneOffset.UTC, localOnlyAudio = true))
        synchronized(runtime.lock) {
            runtime.store.writeLegacy(file.name, ByteArray(SAMPLE_RATE * 2) { 17 })
            runtime.store.sweep()
        }
        val before = file.readBytes()
        try {
            val review = ReviewedRecordDeletion(record, Sources.AUDIO, vault.deletionImpact(setOf(record)))
            val result = audio.deleteAudioRecord(review) {}.get(10, SECONDS)
            assertEquals(RecordDeletionResult(1, AudioCleanupProblem.UNKNOWN_RANGE), result)
            assertNull(vault.get(record))
            assertEquals(record, vault.pendingActivityAudio().single().id)
            assertArrayEquals(before, file.readBytes())
            assertTrue(runBlocking { audio.backupCleanup().first().pending })
        } finally {
            synchronized(runtime.lock) { runtime.store.removeAtomic(file) }
            runtime.requireInitialized()
        }
        assertTrue(vault.pendingActivityAudio().isEmpty())
    }

    @Test fun rejectedDeletionLeavesTheRecorderAndOtherConversationsAlone() {
        val app = emptyTestApp()
        val audio = AudioController(app)
        val runtime = AudioRuntime.get(app)
        val vault = app.vault
        val id = UUID.randomUUID().toString()
        val file = File(app.noBackupFilesDir, "audio/$id.pcm.enc")
        // This process also tests a 15-minute deletion. Keep the rejected operation independent
        // of the intervals already confirmed by another test.
        val start = System.currentTimeMillis() - 3_600_000L
        val root = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "样稿", "我：周一取画册。", start, start + 1000,
            sourceRef = "audio:$id", method = "asr"), ZoneOffset.UTC, localOnlyAudio = true))
        synchronized(runtime.lock) {
            // A retained encrypted file without the original index row.
            runtime.store.writeLegacy(file.name, ByteArray(SAMPLE_RATE * 2) { 13 })
            runtime.store.sweep()
            vault.deleteLocalActivityRecords(setOf(root))
            runtime.markActivityAudioPendingLocked()
        }
        fun refused(work: CompletableFuture<*>) {
            val error = assertThrows(ExecutionException::class.java) { work.get(10, SECONDS) }
            assertTrue(error.cause is UnknownAudioRange)
        }
        val before = file.readBytes()
        val token = runtime.generation
        val other = "new-conversation"
        val microphone = runtime.stopMicrophone
        val enabled = app.prefs.enabled(Sources.AUDIO)
        var stops = 0
        try {
            assertThrows(UnknownAudioRange::class.java) { runtime.requireInitialized() }
            runtime.stopMicrophone = { stops++ }
            app.prefs.setEnabled(Sources.AUDIO, true)
            val samples = ShortArray(SAMPLE_RATE) { (it % 177 + 1).toShort() }
            val captureStart = start + 2000
            assertFalse("An earlier confirmed deletion covers this fixture",
                runtime.isForgotten(start, captureStart + 1000))
            val queue = CountDownLatch(1)
            runtime.submit { queue.await(10, SECONDS) }
            val clear = try {
                val work = audio.clearAudio()
                runtime.captured(samples, captureStart, token, "pending-capture",
                    runtime.reserveCapture(token, captureStart), final = true)
                work
            } finally { queue.countDown() }
            refused(clear)
            runtime.submit { Unit }.get(10, SECONDS)
            synchronized(runtime.lock) {
                val saved = runtime.store.clips().single { it.getLong("start") == captureStart }
                assertArrayEquals(FloatArray(samples.size) { samples[it] / 32768f },
                    runtime.store.pcm(saved.audioClipId()), 0f)
            }
            assertFalse(runtime.clearingAudio)
            assertEquals(0, stops)
            assertEquals(token, runtime.generation)
            refused(audio.deleteSince(start))
            assertFalse(runtime.isForgotten(start, start + 1000))
            refused(audio.deleteConversationAudio(other, setOf("missing")))
            assertFalse(other in runtime.cleanupProtection().busyConversations)

            // Cancelling only the wait must neither lift the fence early nor leave it behind.
            val release = CountDownLatch(1)
            runtime.submit { release.await(10, SECONDS) }
            try {
                assertTrue(audio.deleteConversationAudio(other, setOf("missing")).cancel(false))
                assertTrue(other in runtime.cleanupProtection().busyConversations)
            } finally { release.countDown() }
            runtime.submit { Unit }.get(10, SECONDS)
            assertFalse(other in runtime.cleanupProtection().busyConversations)
            assertArrayEquals(before, file.readBytes())
            assertEquals(root, vault.pendingActivityAudio().single().id)
        } finally {
            app.prefs.setEnabled(Sources.AUDIO, enabled)
            runtime.stopMicrophone = microphone
            synchronized(runtime.lock) { runtime.store.removeAtomic(file) }
            runtime.requireInitialized()
        }
        assertTrue(vault.pendingActivityAudio().isEmpty())
        assertEquals(DeleteConversationAudioResult.NOT_FOUND, audio.deleteConversationAudio(other, setOf("missing")).get(10, SECONDS))
        audio.deleteSince(start).get(10, SECONDS)
        assertTrue(runtime.isForgotten(start, start + 1000))
        assertTrue(synchronized(runtime.lock) { runtime.store.clips().isEmpty() })
        val later = System.currentTimeMillis() + 1000L
        assertFalse(runtime.isForgotten(later, later + 1000))
    }

    @Test fun slowDeletionKeepsSpeechAfterConfirmationInTheSameBlock() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val audio = AudioController(app)
        val enabled = app.prefs.enabled(Sources.AUDIO)
        val gate = CountDownLatch(1)
        try {
            app.prefs.setEnabled(Sources.AUDIO, true)
            val token = runtime.generation
            runtime.submit { gate.await(10, SECONDS) }
            val earliest = System.currentTimeMillis()
            val deletion = audio.deleteSince(earliest - 900_000)
            val latest = System.currentTimeMillis()
            val start = earliest - 2_000
            val samples = ShortArray(5 * SAMPLE_RATE) { if (it < 2 * SAMPLE_RATE) 91 else (it % 223 + 120).toShort() }
            runtime.captured(samples, start, token, "overlap", runtime.reserveCapture(token, start),
                final = true, firstFrame = 0L)
            val call = CallRun(CallApp("test.meeting", 10020, "Conference", 1), start = start - 2000)
            runtime.captured(samples, start, token, call.id, runtime.reserveCapture(token, start),
                final = true, firstFrame = 2L * SAMPLE_RATE, call = call)
            gate.countDown()
            deletion.get(10, SECONDS)
            runtime.submit { Unit }.get(10, SECONDS)
            synchronized(runtime.lock) {
                val clips = runtime.store.clips().associateBy { it.getString("captureRun") }
                assertEquals(setOf("overlap", call.id), clips.keys)
                assertTrue(clips.getValue(call.id).automaticCall())
                assertEquals(call.meeting, clips.getValue(call.id).getString("meeting"))
                assertFalse(clips.getValue("overlap").automaticCall())
                for ((run, clip) in clips) {
                    val time = clip.getLong("start")
                    assertTrue(time in earliest..latest)
                    val offset = ((time - start) * SAMPLE_RATE / 1000L).toInt()
                    assertEquals(offset + (if (run == call.id) 2 * SAMPLE_RATE else 0), clip.getInt("cutFirst"))
                    assertEquals(start + 5_000, clip.audioEnd())
                    assertArrayEquals(FloatArray(samples.size - offset) { samples[it + offset] / 32768f },
                        runtime.store.pcm(clip.audioClipId()), 0f)
                }
            }
        } finally {
            gate.countDown()
            app.prefs.setEnabled(Sources.AUDIO, enabled)
            audio.clearAudio().get(10, SECONDS)
        }
    }

    @Test fun aStoragePauseIsDurableEvenBeforeTheCurrentRecognitionPassCanEnd() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val enabled = app.prefs.enabled(Sources.AUDIO)
        val token = runtime.generation
        val held = mutableListOf<PendingAudioWrites.Reservation>()
        val start = System.currentTimeMillis() + 1_000
        val gap = AudioSaveGap(start, start + 1_200)
        val gate = CountDownLatch(1)
        val busy = CountDownLatch(1)
        val worker = runtime.submit { busy.countDown(); check(gate.await(12, SECONDS)) }
        try {
            check(runtime.store.saveGaps.pending.isEmpty() && busy.await(3, SECONDS))
            app.prefs.setEnabled(Sources.AUDIO, true)
            runtime.requested = true
            assertThrows(RecordingStorageFull::class.java) {
                repeat(13) { held += runtime.reserveCapture(token, start) }
            }
            held.first().close()
            assertTrue(runtime.finishStoragePause(token, gap.end))
            val deadline = System.nanoTime() + SECONDS.toNanos(3)
            while (runtime.store.saveGaps.pending.isEmpty() && System.nanoTime() < deadline) Thread.sleep(20)
            assertFalse(worker.isDone)
            synchronized(runtime.lock) {
                val reopened = EncryptedAudioStore(app)
                reopened.saveGaps.load()
                assertEquals(listOf(gap), reopened.saveGaps.pending)
            }
        } finally {
            runtime.requested = false
            held.forEach { it.close() }
            gate.countDown()
            worker.get(10, SECONDS)
            runtime.submit { synchronized(runtime.lock) { runtime.store.saveGaps.dismiss(listOf(gap)) } }.get(10, SECONDS)
            app.prefs.setEnabled(Sources.AUDIO, enabled)
        }
    }

    @Test fun aLateWaiterCannotStopTheNewRecorderButAClearReleasesItsOwner() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val audio = AudioController(app)
        val waiting = synchronized(runtime.control) {
            runtime.newSession()
            runtime.requested = true
            runtime.generation
        }
        val released = CountDownLatch(1)
        val exit = CompletableFuture.runAsync {
            check(released.await(5, SECONDS))
            runtime.microphoneStopped(waiting)
        }
        var next = waiting
        try {
            assertTrue(audio.state().starting)
            synchronized(runtime.control) {
                runtime.requested = false
                runtime.newSession()
                runtime.requested = true
                next = runtime.generation
                runtime.microphoneStarted(next)
                runtime.silenced = true
            }
            released.countDown()
            exit.get(5, SECONDS)
            assertTrue(audio.state().recording && runtime.requested && runtime.silenced)
            assertFalse(audio.state().starting)
            synchronized(runtime.control) {
                runtime.requested = false
                runtime.newSession(discard = true)
            }
            runtime.microphoneStopped(next)
            assertFalse(audio.state().recording || audio.state().starting || runtime.silenced)
        } finally {
            released.countDown()
            runtime.microphoneStopped(next)
        }
    }

    @Test fun aRetiringCallKeepsItsOwnTailAndWarningAcrossRestartButNeverAcrossADiscard() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val audio = AudioController(app)
        val enabled = app.prefs.enabled(Sources.AUDIO)
        try {
            app.prefs.setEnabled(Sources.AUDIO, true)
            for (tail in listOf(true, false)) for (discard in listOf(false, true)) {
                val call = CallRun(CallApp("sample.call", 10005, "Test", 1L))
                val owner = synchronized(runtime.control) { runtime.beginCall(call.id) }
                val reservation = runtime.reserveCapture(owner.generation, call.start)
                if (discard) audio.clearAudio().get(10, SECONDS)
                synchronized(runtime.control) { runtime.newSession() }
                assertEquals(!discard, runtime.mayFinishCall(owner))
                val size = if (tail) SAMPLE_RATE else SAMPLE_RATE * AUDIO_CLIP_SECONDS
                runtime.captured(ShortArray(size) { 72 }, call.start, owner.generation,
                    call.id, reservation, final = tail, firstFrame = 0, call = call, callOwner = owner)
                runtime.callOutcome(call, CallLevels.PlaybackOnly)
                runtime.captureFinished(call.id)
                runtime.submit { Unit }.get(10, SECONDS)
                synchronized(runtime.lock) {
                    val rows = runtime.store.clips()
                    if (discard) assertTrue(rows.isEmpty())
                    else {
                        val clip = rows.single()
                        assertEquals(call.id, clip.getString("captureRun"))
                        assertEquals(CallAudioWarning.NoMicrophone, clip.callWarning())
                        assertArrayEquals(FloatArray(size) { 72 / 32768f }, runtime.store.pcm(clip.audioClipId()), 0f)
                    }
                }
            }
        } finally {
            app.prefs.setEnabled(Sources.AUDIO, enabled)
            audio.clearAudio().get(10, SECONDS)
        }
    }

    @Test fun successfulClearDropsLateOldSamplesEvenIfTheScreenStoppedWaiting() {
        val app = emptyTestApp()
        val audio = AudioController(app)
        val runtime = AudioRuntime.get(app)
        val token = runtime.generation
        val enabled = app.prefs.enabled(Sources.AUDIO)
        val microphone = runtime.stopMicrophone
        var stops = 0
        try {
            app.prefs.setEnabled(Sources.AUDIO, true)
            runtime.stopMicrophone = { stops++ }
            val start = System.currentTimeMillis()
            assertFalse(runtime.isForgotten(start + 1000, start + 2000))
            val samples = ShortArray(SAMPLE_RATE) { 57 }
            val saved = synchronized(runtime.lock) { runtime.store.add(samples, start) }
            val gate = CountDownLatch(1)
            runtime.submit { gate.await(10, SECONDS) }
            try {
                assertTrue(audio.clearAudio().cancel(false))
                assertTrue(runtime.clearingAudio)
                assertEquals(token, runtime.generation)
                runtime.captured(samples, start + 1000, token, "late-capture",
                    runtime.reserveCapture(token, start + 1000), final = true)
            } finally { gate.countDown() }
            runtime.submit { Unit }.get(10, SECONDS)
            assertEquals(1, stops)
            assertEquals(token + 1, runtime.generation)
            assertFalse(runtime.clearingAudio)
            assertFalse(app.prefs.audioCaptureWanted)
            synchronized(runtime.lock) {
                assertFalse(runtime.store.hasStoredPcm(saved))
                assertTrue(runtime.store.clips().isEmpty())
            }
        } finally {
            runtime.stopMicrophone = microphone
            app.prefs.setEnabled(Sources.AUDIO, enabled)
        }
    }
}
