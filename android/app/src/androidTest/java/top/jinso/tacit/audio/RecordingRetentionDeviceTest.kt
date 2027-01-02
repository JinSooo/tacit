package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.TacitApp
import top.jinso.tacit.backup.CloudAccount
import top.jinso.tacit.backup.CloudFailure
import top.jinso.tacit.backup.CloudIssue
import top.jinso.tacit.backup.PhoneBackupService
import top.jinso.tacit.backup.PhoneProfile
import top.jinso.tacit.backup.PhoneStorage
import top.jinso.tacit.backup.Provider
import top.jinso.tacit.backup.RemoteBytes
import top.jinso.tacit.backup.hexText
import top.jinso.tacit.backup.newPhoneBackupKey
import top.jinso.tacit.backup.sha256
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.ReviewedRecordDeletion
import top.jinso.tacit.sources.Sources
import java.io.File
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.TimeUnit.SECONDS

@RunWith(AndroidJUnit4::class)
class RecordingRetentionDeviceTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val pcm = ShortArray(SAMPLE_RATE) { (it % 113 + 1).toShort() }

    @Test fun onlyExplicitInterviewBlocksSurviveSqlCipherReopenAndExpiry() {
        val root = File(context.noBackupFilesDir, "retention-${UUID.randomUUID()}")
        val dir = File(root, "audio").apply { mkdirs() }
        fun open() = EncryptedAudioStore(dir, ::openAudioKeystoreKey)
        val at = System.currentTimeMillis() - 9L * 86_400_000L
        val session = UUID.randomUUID().toString()
        try {
            val original = open()
            val passive = original.add(pcm, at, captureRun = "daily", firstFrame = 0, dailySession = session)
            val interview = original.add(pcm, at + 2000, captureRun = "chosen", firstFrame = 0,
                dailySession = session, keepInterview = true)
            val interrupted = original.add(pcm, at + 4000, captureRun = "resumed", firstFrame = 0, dailySession = session)
            val next = open()
            next.prune(7)
            assertFalse(next.hasStoredPcm(passive))
            assertFalse(next.hasStoredPcm(interrupted))
            val archive = open()
            val review = archive.keptRecordings(7).single()
            assertEquals(setOf(interview), review.ids)
            assertEquals(session, review.group)
            assertFalse(archive.exists(interview))
            assertTrue(archive.playable(interview))
            assertArrayEquals(FloatArray(pcm.size) { pcm[it] / 32768f }, archive.pcm(interview), 0f)
            assertFalse(archive.changeRecordingRetention(review, 7, { _, _ -> true }))
            assertTrue(archive.changeRecordingRetention(review, 7, { _, _ -> true }, approvedRemoval = true))
            assertFalse(open().hasStoredPcm(interview))
            assertTrue(open().keptRecordings(7).isEmpty())
        } finally { root.deleteRecursively() }
    }

    @Test fun futureChoiceIsLocalDurableAndDoesNotTurnOnRecording() {
        val name = "test-interview-${UUID.randomUUID()}"
        val isolated = object : ContextWrapper(context) {
            override fun getSharedPreferences(ignored: String, mode: Int) = context.getSharedPreferences(name, Context.MODE_PRIVATE)
        }
        try {
            val prefs = Preferences(isolated)
            assertFalse(prefs.keepFutureInterviews)
            val days = prefs.retentionDays
            prefs.keepFutureInterviews = true
            val reopened = Preferences(isolated)
            assertTrue(reopened.keepFutureInterviews)
            assertFalse(reopened.audioCaptureWanted)
            assertFalse(reopened.enabled(Sources.AUDIO))
            assertEquals(days, reopened.retentionDays)
            reopened.keepFutureInterviews = false
            assertFalse(Preferences(isolated).keepFutureInterviews)
        } finally { context.deleteSharedPreferences(name) }
    }

    /** Use the same disposable package fence as AudioDeletionRecoveryDeviceTest. */
    private fun emptyTestApp(): TacitApp {
        val app = context.applicationContext as TacitApp
        assumeTrue(Build.HARDWARE == "ranchu" && app.packageName.startsWith("top.jinso.tacit.testclear."))
        val runtime = AudioRuntime.get(app)
        runtime.requireInitialized()
        val vault = app.vault
        val disk = runtime.store
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && vault.syncConnection() == null)
        check(vault.localConversationRecords().isEmpty() && vault.pendingActivityAudio().isEmpty())
        check(disk.clips().isEmpty() && disk.speakers().isEmpty())
        return app
    }

    @Test fun checkedMicrophoneFramesRemainLocalAndPlayableWithoutAModelOrADeviceConnection() {
        val app = emptyTestApp()
        val runtime = AudioRuntime.get(app)
        val audio = AudioController(app)
        val enabled = app.prefs.enabled(Sources.AUDIO)
        val token = runtime.generation
        val at = System.currentTimeMillis() - 60_000
        fun write(start: Long, take: Interview?) {
            val reservation = runtime.reserveCapture(token, start)
            val buffer = runtime.dailyBuffer(token, take) { reservation }
            buffer.append(pcm, pcm.size, start + 1_000)
            buffer.checkpoint()
            buffer.finish()
            runtime.submit {}.get(10, SECONDS)
        }
        try {
            app.prefs.setEnabled(Sources.AUDIO, true)
            // Simulate only the service's state signals. Do not start a recorder or request a permission.
            val sessions = runtime.interviews
            assertFalse(audio.startInterview(true))
            synchronized(runtime.control) {
                runtime.requested = true
                runtime.microphoneStarted(token)
            }
            assertFalse(audio.startInterview(true))
            sessions.afterRead(token, null, false)
            runtime.playingOut = true
            assertFalse(audio.startInterview(true))
            runtime.playingOut = false
            assertTrue(audio.startInterview(true))
            val take = checkNotNull(sessions.current(token))
            assertEquals(take, audio.interview.value)
            write(at, take)
            assertTrue(audio.keptRecordings().get(10, SECONDS).isEmpty())
            runtime.microphoneStopped(token)
            assertNull(audio.interview.value)
            write(at + 4_000, sessions.current(token))
            val held = audio.keptRecordings().get(10, SECONDS).single()
            assertEquals(take.id, held.group)
            val part = held.parts.single()
            assertEquals(at, part.start)
            assertTrue(part.interviewPreview)
            val disk = runtime.store
            synchronized(runtime.lock) {
                assertEquals(2, disk.clips().size)
                assertNotEquals(take.id, disk.clips().single { it.audioClipId() != part.id }.optString("dailySession"))
                assertArrayEquals(FloatArray(pcm.size) { pcm[it] / 32768f }, disk.interviewSamples(part), 0f)
            }
            val owner = Any()
            audio.playInterview(part, owner).get(10, SECONDS)
            assertEquals(part.playbackKey, audio.playingSpeaker.value)
            audio.stopTranscriptPlayback(owner)
            assertTrue(audio.changeRecordingRetention(held, false).get(10, SECONDS))
            assertNull(synchronized(runtime.lock) { disk.interviewSamples(part) })
            assertTrue(app.vault.localConversationRecords().isEmpty())
            assertFalse(app.prefs.audioCaptureWanted)
        } finally {
            runtime.microphoneStopped(token)
            app.prefs.setEnabled(Sources.AUDIO, enabled)
            audio.clearAudio().get(10, SECONDS)
        }
    }

    @Test fun controllerKeepsAConfirmedLocalSceneAndExplicitHistoryDeletionStillErasesIt() =
        confirmedLocalScene(privateCorrection = false)

    @Test fun privateCorrectionWithdrawsPlaybackAndExpiredPcmBeforeAnotherRead() =
        confirmedLocalScene(privateCorrection = true)

    private fun confirmedLocalScene(privateCorrection: Boolean) =
        withPublishedScene(pcm) { app, id, root, body, remove ->
            val vault = app.vault
            val runtime = AudioRuntime.get(app)
            val disk = runtime.store
            val audio = AudioController(app)
            val choice = requireNotNull(audio.reviewRecording(setOf(root)).get(10, SECONDS))
            assertTrue(audio.changeRecordingRetention(choice, false).get(10, SECONDS))
            assertEquals(0, audio.saveLocalRetention(1, 0).get(10, SECONDS))
            val kept = requireNotNull(audio.reviewRecording(setOf(root)).get(10, SECONDS))
            assertNotNull(kept.group)
            val detail = audio.transcriptDetails(mapOf(root to body)).get(10, SECONDS).getValue(root)
            assertNull(detail.audio.values.single().expiresAt)
            assertFalse(audio.changeRecordingRetention(kept, false).get(10, SECONDS))
            if (privateCorrection) {
                checkNotNull(vault.ingest(Draft(Sources.CORRECTION, "修正", "我：纸船到了。",
                    corrects = root, private = true, method = "manual")))
                val next = audio.transcriptDetails(mapOf(root to body)).get(10, SECONDS).getValue(root)
                assertTrue(next.audio.isEmpty())
                assertFalse(synchronized(runtime.lock) { disk.hasStoredPcm(id) })
                assertNull(audio.reviewRecording(setOf(root)).get(10, SECONDS))
                assertTrue(audio.keptRecordings().get(10, SECONDS).isEmpty())
            }
            assertEquals(RecordDeletionResult(if (privateCorrection) 2 else 1), remove())
            assertNull(vault.get(root))
            assertFalse(synchronized(runtime.lock) { disk.hasStoredPcm(id) })
            assertFalse(audio.changeRecordingRetention(choice, false).get(10, SECONDS))
            assertTrue(audio.keptRecordings().get(10, SECONDS).isEmpty())
        }

    /** Only the remote object store is replaced. Exercise the actual publication transaction,
     * SQLCipher receipts, expiry, playback fence and "stop backup" action on a disposable AVD. */
    @Test fun replayExpiredLineFromBackupThenRevokeTheOpenTranscript() =
        withPublishedScene(ShortArray(SAMPLE_RATE)) { app, id, root, _, _ ->
            val runtime = AudioRuntime.get(app)
            val vault = app.vault
            val storage = TestStorage()
            val service = PhoneBackupService(app) { storage }
            check(service.profile() == null && app.vault.drivePlan() == null)
            val account = CloudAccount(Provider.WEBDAV, "https://storage.invalid/dav/", "fixture", "fixture")
            val shown = listOf(requireNotNull(vault.get(root)))
            runBlocking {
                try {
                    assertTrue("only the published local transcript is eligible", vault.hasBackupLineSource(id, root))
                    val point = requireNotNull(service.backUp(PhoneProfile(account, newPhoneBackupKey())))
                    assertEquals(1, point.clips)
                    assertNotNull("the open backup has its own line catalog", service.profile()?.lineCatalog)
                    assertNotNull("the publication transaction promoted the line", vault.backupLines(root))
                    synchronized(runtime.lock) {
                        runtime.store.prune(1)
                        assertFalse(runtime.store.hasStoredPcm(id))
                    }
                    storage.reads.clear()
                    val line = service.lineChoices(shown).getValue(root).values.single()
                    assertTrue(storage.reads.isEmpty())
                    val owner = Any()
                    service.playLine(line, owner)
                    assertEquals(1, storage.reads.count { "-pcm-" in it })
                    assertFalse(storage.reads.any { "-text-" in it })
                    assertFalse(synchronized(runtime.lock) { runtime.store.hasStoredPcm(id) })
                    service.stop()
                    assertNull(runtime.playback.speaker.value)
                    assertNull(vault.backupLines(root))
                    storage.reads.clear()
                    assertTrue(service.lineChoices(shown).isEmpty())
                    val rejected = runCatching { service.playLine(line, owner) }.exceptionOrNull()
                    assertTrue(rejected is CloudFailure && rejected.issue == CloudIssue.CHANGED)
                    assertTrue(storage.reads.isEmpty())
                    assertEquals(shown.single().body, vault.get(root)?.body)
                } finally {
                    if (service.profile() != null) service.stop()
                }
            }
        }

    @Test fun aNewPointWithoutLocalAudioKeepsTheOlderLineUntilItsPointIsRemoved() =
        retirePoint(interrupt = false)

    @Test fun aFailedObjectDeleteCannotUndoAnAlreadyConfirmedLineWithdrawal() =
        retirePoint(interrupt = true)

    private fun retirePoint(interrupt: Boolean) =
        withPublishedScene(ShortArray(SAMPLE_RATE)) { app, _, root, _, _ ->
            val runtime = AudioRuntime.get(app)
            val storage = TestStorage()
            val service = PhoneBackupService(app) { storage }
            check(service.profile() == null && app.vault.drivePlan() == null)
            val account = CloudAccount(Provider.S3, "https://storage.invalid/", "fixture", "fixture", "example", "us-east-1")
            val shown = listOf(requireNotNull(app.vault.get(root)))
            runBlocking {
                try {
                    val first = requireNotNull(service.backUp(PhoneProfile(account, newPhoneBackupKey())))
                    synchronized(runtime.lock) { runtime.store.prune(1) }
                    val stale = service.lineChoices(shown).getValue(root).values.single()
                    val second = requireNotNull(service.backUp())
                    assertEquals(0, second.clips)
                    val current = requireNotNull(service.profile())
                    val preview = service.preview(current, 1)
                    assertTrue(preview.reclaim > 0)
                    storage.reads.clear()
                    val line = service.lineChoices(shown).getValue(root).values.single()
                    assertEquals(first, line.point)
                    assertNotEquals(stale.catalog, line.catalog)
                    val owner = Any()
                    val rejected = runCatching { service.playLine(stale, owner) }.exceptionOrNull()
                    assertTrue(rejected is CloudFailure && rejected.issue == CloudIssue.CHANGED)
                    assertTrue(storage.reads.isEmpty())
                    service.playLine(line, owner)
                    assertEquals(1, storage.reads.count { "-pcm-" in it })
                    // Hold a second request at the player boundary without depending on the
                    // length of a silent track or how quickly the emulator drains AudioTrack.
                    runtime.playback.stopBackupLine()
                    val pending = requireNotNull(runtime.playback.toggle(line.key, owner, line.audio))
                    var playingOnDelete: Boolean? = null
                    storage.beforeDelete = {
                        if (playingOnDelete == null) playingOnDelete = runtime.playback.isActive(pending)
                        if (interrupt) throw CloudFailure(CloudIssue.OFFLINE)
                    }
                    if (interrupt) {
                        val failed = runCatching { service.cleanup(current, preview) }.exceptionOrNull()
                        assertTrue(failed is CloudFailure && failed.issue == CloudIssue.PARTIAL)
                    } else service.cleanup(current, preview)
                    assertEquals(false, playingOnDelete)
                    assertNull(app.vault.backupLines(root))
                    assertFalse("the removed point still owns a playback request", runtime.playback.isActive(pending))
                    storage.reads.clear()
                    assertTrue(service.lineChoices(shown).isEmpty())
                    val replay = runCatching { service.playLine(line, owner) }.exceptionOrNull()
                    assertTrue(replay is CloudFailure && replay.issue == CloudIssue.CHANGED)
                    assertEquals(shown.single().body, app.vault.get(root)?.body)
                    assertTrue(storage.reads.isEmpty())
                    if (interrupt) {
                        storage.beforeDelete = {}
                        val retry = requireNotNull(service.profile())
                        service.cleanup(retry, service.preview(retry, 1))
                        assertEquals(0L, service.preview(requireNotNull(service.profile()), 1).reclaim)
                        assertTrue(service.lineChoices(shown).isEmpty())
                    }
                } finally {
                    if (service.profile() != null) service.stop()
                }
            }
        }

    private class TestStorage : PhoneStorage {
        var beforeDelete: () -> Unit = {}
        val reads = mutableListOf<String>()
        private val objects = mutableMapOf<String, ByteArray>()
        override fun read(name: String, limit: Int, head: Boolean): RemoteBytes? {
            reads += name
            val bytes = objects[name] ?: return null
            require(head || bytes.size <= limit)
            return RemoteBytes(if (head) byteArrayOf() else bytes.copyOf(), sha256(bytes).hexText(), bytes.size.toLong())
        }
        override fun put(name: String, bytes: ByteArray, priorTag: String?, create: Boolean, beforeRetry: (() -> Unit)?) {
            check(!create || name !in objects)
            check(priorTag == null || priorTag == sha256(objects.getValue(name)).hexText())
            objects[name] = bytes.copyOf()
        }
        override fun delete(name: String, tag: String, version: String?) {
            check(tag == sha256(objects.getValue(name)).hexText())
            beforeDelete()
            objects.remove(name)
        }
    }

    private fun withPublishedScene(
        pcm: ShortArray, verify: (TacitApp, String, String, String, () -> RecordDeletionResult?) -> Unit,
    ) {
        val app = emptyTestApp()
        val audio = AudioController(app)
        val initialDays = audio.savedRetentionDays().get(10, SECONDS)
        val enabled = app.prefs.enabled(Sources.AUDIO)
        try {
            // Match the ASR publication gate without requesting permission or starting capture.
            app.prefs.setEnabled(Sources.AUDIO, true)
            publishAndVerify(app, audio, pcm, verify)
        } finally {
            app.prefs.setEnabled(Sources.AUDIO, enabled)
            audio.saveLocalRetention(initialDays, 0).get(10, SECONDS)
            // History erasure intentionally preserves the user's selected voice. This disposable
            // app began empty, so retire the synthetic voice and any uncommitted clip as well.
            audio.clearAudio().get(10, SECONDS)
        }
    }

    private fun publishAndVerify(
        app: TacitApp, audio: AudioController, pcm: ShortArray,
        verify: (TacitApp, String, String, String, () -> RecordDeletionResult?) -> Unit,
    ) {
        val vault = app.vault
        val runtime = AudioRuntime.get(app)
        val disk = runtime.store
        val at = System.currentTimeMillis() - 2L * 86_400_000L
        val scene = UUID.randomUUID().toString()
        val line = JSONObject().put("start", 0).put("length", pcm.size).put("speaker", "voice")
            .put("text", "纸船靠岸了。")
        val clip = synchronized(runtime.lock) {
            val id = disk.add(pcm, at, captureRun = UUID.randomUUID().toString())
            disk.clip(id)!!.put("analyzed", true).put("conversation", scene)
                .put("utterances", JSONArray().put(line))
        }
        val publication = requireNotNull(audioPublication(clip, listOf(line), ZoneOffset.UTC) { "我" })
        val id = publication.clipId
        val body = publication.body
        val root = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "纸船", body, publication.start, publication.end,
            sourceRef = "audio:$id", method = "asr", conversationScene = publication.conversationScene),
            publication.offset, freshMicrophone = publication.freshMicrophone))
        fun remove() = audio.deleteAudioRecord(ReviewedRecordDeletion(root, Sources.AUDIO,
            vault.deletionImpact(setOf(root)))) {}.get(10, SECONDS)
        try {
            synchronized(runtime.lock) {
                val voice = JSONObject().put("id", "voice").put("me", true).putVector("vector", floatArrayOf(1f, 0f))
                    .put("segments", 1).put("seconds", 1).put("conversations", JSONArray(listOf(scene)))
                disk.addSpeaker(voice)
                disk.addConversation(JSONObject().put("id", scene).put("labels", JSONObject().put("voice", 1)))
                AudioLedger(disk).persistTranscript(clip, root)
                line.put("done", true).put("record", root).remove("text")
                disk.commit(listOf(clip), listOf(voice))
            }
            verify(app, id, root, body, ::remove)
        } finally {
            if (vault.get(root) != null) remove()
        }
    }
}
