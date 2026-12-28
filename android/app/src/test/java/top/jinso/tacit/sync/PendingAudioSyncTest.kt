package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.audio.*
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.SegmentCursor
import top.jinso.tacit.data.SyncDestination
import java.io.File
import java.io.IOException
import java.time.Instant
import javax.crypto.spec.SecretKeySpec

class PendingAudioSyncTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = { _: File -> SecretKeySpec(ByteArray(32) { 7 }, "AES") }
    private val lock = Any()
    private val settings = object : LocalAudioSettings {
        override var retentionDays = 0
        override var localAudioVersion = 0
    }

    @Test fun unknownRangeAllowsTextSyncButDoesNotReleaseRecordingsOrFinishErasure() {
        val original = jvmAudioStore(temp.root, key)
        val clip = original.add(ShortArray(SAMPLE_RATE) { 73 }, 1_000L)
        val file = temp.root.resolve("$clip.pcm.enc")
        val before = file.readBytes()
        check(temp.root.resolve(AUDIO_INDEX_DB).delete())
        val store = EncryptedAudioStore(temp.root, key, openIndex = { path, _, _ -> JsonFileAudioIndex(path) },
            syncDirectory = {}, readFragmentClips = { mapOf("deleted" to clip, "kept" to clip) })
        val queue = mutableSetOf("deleted")
        lateinit var access: AudioStorageAccess
        val barrier = LocalAudioBarrier(lock) { access.activityAudioPending = queue.isNotEmpty() }
        access = AudioStorageAccess(lock, barrier, store, settings, {}) {
            assertTrue(Thread.holdsLock(lock))
            store.deleteRecords(queue) { false }
            queue.clear()
        }

        assertFalse(access.readyForAudioSync())
        assertTrue(barrier.done)
        assertEquals(AudioCleanupProblem.UNKNOWN_RANGE, access.cleanupProblem.value)
        assertThrows(UnknownAudioRange::class.java) { access.requireContent() }
        assertEquals(setOf("deleted"), queue)
        assertArrayEquals(before, file.readBytes())

        // Once retention has actually removed the orphan, the next round may use the full store.
        check(file.delete())
        assertTrue(access.readyForAudioSync())
        assertTrue(queue.isEmpty())
        assertNull(access.cleanupProblem.value)
        access.requireContent()
    }

    @Test fun aFailedUpgradeOrCheckpointStillStopsSync() {
        val store = jvmAudioStore(temp.root, key)
        val upgrade = UnknownAudioRange("fixture: upgrade")
        val checkpoint = IOException("fixture: checkpoint")
        var upgrading = true
        val barrier = LocalAudioBarrier(lock) { if (upgrading) throw upgrade }
        val access = AudioStorageAccess(lock, barrier, store, settings, {}) { throw checkpoint }
        access.activityAudioPending = true
        assertSame(upgrade, assertThrows(UnknownAudioRange::class.java) { access.readyForAudioSync() })
        assertFalse(barrier.done)
        upgrading = false
        assertSame(checkpoint, assertThrows(IOException::class.java) { access.readyForAudioSync() })
        assertEquals(AudioCleanupProblem.RETRY, access.cleanupProblem.value)
        assertTrue(access.activityAudioPending)
    }

    @Test fun aMixedPageDefersOnlyRecordingDeletesAndNeverAdvancesPastTheirMissingReceipt() {
        val page = JSONObject().put("cursor", 3).put("more", false).put("changes", JSONArray(
            listOf("old", "ordinary", "prepared").mapIndexed { i, id ->
                JSONObject().put("kind", "delete").put("seq", i + 1).put("id", id)
            }))
        val steps = mutableListOf<String>()
        fun round(audioReady: Boolean, prepared: Boolean) = pullRecordingChanges({ op, body ->
            when (op) {
                "sync" -> page
                "sync.ack" -> {
                    assertEquals(3, body.getInt("cursor"))
                    steps += "ack"
                    JSONObject().put("ok", true)
                }
                else -> error(op)
            }
        }, defer = { prepared && it.id == "prepared" }, deferredAudio = { deletes ->
            assertEquals(listOf("old", "ordinary", "prepared"), deletes.map { it.id })
            if (audioReady) emptySet() else setOf("old")
        }, withdraw = { steps += "withdraw " + it.sorted().joinToString() }) { changes ->
            steps += "apply " + changes.map { (it as RecordChange.Delete).id }.sorted().joinToString()
        }

        round(audioReady = false, prepared = true)
        assertEquals(listOf("withdraw ordinary", "apply ordinary"), steps)
        steps.clear()
        round(audioReady = false, prepared = false)
        assertEquals(listOf("withdraw ordinary, prepared", "apply ordinary, prepared"), steps)
        steps.clear()
        round(audioReady = true, prepared = false)
        assertEquals(listOf("withdraw old, ordinary, prepared", "apply old, ordinary, prepared", "ack"), steps)
    }

    private fun orphan(): Pair<EncryptedAudioStore, String> {
        val clip = jvmAudioStore(temp.root, key).add(ShortArray(SAMPLE_RATE) { 47 }, 1_000L)
        check(temp.root.resolve(AUDIO_INDEX_DB).delete())
        return jvmAudioStore(temp.root, key) to clip
    }

    @Test fun aComputerDeletionCanFindAnUnknownRangeBeforeAnyLocalRequest() {
        val (store, clip) = orphan()
        val pcm = temp.root.resolve("$clip.pcm.enc")
        val encrypted = pcm.readBytes()
        var saved = 0
        fun attempt() = applyRecordingDeletes(listOf(AudioRecordDeletion("withdrawn", clip)), { deletes, persist ->
            store.deleteRecord(deletes.single()) { it }
            persist()
        }) { saved++ }
        assertFalse(attempt())
        assertEquals(0, saved)
        assertArrayEquals(encrypted, pcm.readBytes())
        check(pcm.delete())
        assertTrue(attempt())
        assertEquals(1, saved)
        val failure = IOException("fixture: checkpoint")
        assertSame(failure, assertThrows(IOException::class.java) {
            applyRecordingDeletes(listOf(AudioRecordDeletion("retry", clip)), { _, _ -> throw failure }) { fail() }
        })
        val unrelated = UnknownAudioRange("fixture: after erase")
        assertSame(unrelated, assertThrows(UnknownAudioRange::class.java) {
            applyRecordingDeletes(listOf(AudioRecordDeletion("retry", clip)), { _, commit -> commit() }) { throw unrelated }
        })
    }

    @Test fun anExplicitCleanupWaitsForItsOwnBoundaryWithoutFinishingOrBeingAcknowledged() = runBlocking {
        val (store, clip) = orphan()
        val pcm = temp.root.resolve("$clip.pcm.enc")
        val encrypted = pcm.readBytes()
        val operations = mutableListOf<String>()
        suspend fun round() = syncExplicitCleanup({ op, body ->
            operations += op
            when (op) {
                "audio.sync" -> JSONObject().put("delete_conversations", JSONArray().put(clip))
                "audio.sync.ack" -> {
                    assertEquals(listOf(clip), body.getJSONArray("deleted").strings())
                    JSONObject().put("acknowledged", true)
                }
                else -> error(op)
            }
        }, receive = { time, _ -> assertNull(time); null }) { _, refs -> store.applyExplicitCleanup(null, refs) { it } }
        round()
        assertEquals(listOf("audio.sync"), operations)
        assertArrayEquals(encrypted, pcm.readBytes())
        check(pcm.delete())
        round()
        assertEquals(listOf("audio.sync", "audio.sync", "audio.sync.ack"), operations)
    }

    @Test fun replayPassesIndependentEditsAndGovernanceInOrderButNeverAcknowledgesAcrossAHole() {
        val old = "1".repeat(26)
        val fresh = "2".repeat(26)
        val revision = "3".repeat(26)
        fun change(seq: Int, kind: String, id: String) = JSONObject().put("seq", seq).put("kind", kind).put("id", id)
        fun correction(seq: Int, id: String, parent: String) = change(seq, "correction", id)
            .put("record", JSONObject().put("id", id).put("corrects", parent))
        fun alias(seq: Int, root: String) = change(seq, "participant_alias", root).put("record_id", root)
            .put("participant", "1").put("alias_revision", revision).put("line_index", 0).put("name", "访客")
        fun page(cursor: Int, more: Boolean, vararg rows: JSONObject) = JSONObject().put("cursor", cursor)
            .put("more", more).put("participant_aliases", 1).put("changes", JSONArray(rows.toList()))
        val pages = mapOf(
            0 to page(1, true, change(1, "delete", "before")),
            1 to page(7, true, change(2, "delete", old), correction(3, "held", old),
                correction(4, "edit", fresh), change(5, "summary_exclusion", fresh),
                change(6, "delete", "ordinary"), alias(7, old)),
            7 to page(8, true),
            8 to page(15, false, correction(9, "child", "held"), alias(10, fresh),
                correction(11, "other", "edit"), change(12, "delete", "edit"),
                change(13, "summary_exclusion", old), correction(14, "later", fresh),
                change(15, "delete", "end")),
        )
        val acks = mutableListOf<Int>()
        val reads = mutableListOf<Int>()
        val applied = mutableListOf<String>()
        val withdrawn = mutableListOf<String>()
        val saved = mutableSetOf<String>()
        val tombstones = mutableSetOf<String>()
        fun round(ready: Boolean) {
            reads.clear()
            acks.clear()
            applied.clear()
            withdrawn.clear()
            pullRecordingChanges({ op, body ->
                val cursor = body.getInt("cursor")
                when (op) {
                    "sync" -> pages.getValue(cursor).also { reads += cursor }
                    "sync.ack" -> {
                        assertTrue(body.getBoolean("summary_exclusions"))
                        assertEquals(1, body.getInt("participant_aliases"))
                        acks += cursor
                        JSONObject().put("ok", true)
                    }
                    else -> error(op)
                }
            }, defer = { false }, deferredAudio = { if (ready) emptySet() else setOf(old) },
                withdraw = { withdrawn += it }) { batch ->
                for (change in batch) when (change) {
                    is RecordChange.Delete -> {
                        assertTrue(change.id in withdrawn)
                        applied += "delete " + change.id
                        tombstones += change.id
                        saved -= change.id
                    }
                    is RecordChange.Correction -> {
                        val id = change.record.getString("id")
                        applied += "correct " + id
                        if (id !in tombstones && change.record.getString("corrects") !in tombstones) saved += id
                    }
                    is RecordChange.ParticipantName -> applied += "alias " + change.change.recordId
                    is RecordChange.SummaryExclusion -> applied += "exclude " + change.id
                }
            }
        }
        repeat(2) {
            round(false)
            assertEquals(listOf(0, 1, 7, 8), reads)
            assertEquals(listOf(1), acks)
            assertEquals(listOf("delete before", "correct edit", "exclude " + fresh, "delete ordinary",
                "alias " + fresh, "correct other", "delete edit", "correct later", "delete end"), applied)
            assertEquals(listOf("before", "ordinary", "edit", "end"), withdrawn)
            assertFalse("edit" in saved)
            assertTrue("later" in saved)
        }
        round(true)
        assertEquals(listOf(1, 7, 8, 15), acks)
        assertTrue(old in tombstones)
        assertTrue("later" in saved)
        assertFalse("edit" in saved)
    }

    @Test fun aHeldItemCannotCauseUnboundedReadAheadOrAFalseAckOnEmptyPages() {
        val read = mutableListOf<Int>()
        pullRecordingChanges({ op, body ->
            assertEquals("sync", op)
            val cursor = body.getInt("cursor")
            read += cursor
            check(cursor < 20)
            val rows = JSONArray()
            if (cursor == 0) rows.put(JSONObject().put("kind", "delete").put("seq", 1).put("id", "waiting"))
            JSONObject().put("changes", rows).put("cursor", cursor + 1).put("more", true)
        }, defer = { true }, withdraw = { fail() }) { assertTrue(it.isEmpty()) }
        assertTrue(read.size in 2..8)
        assertEquals(read.indices.toList(), read)
    }

    @Test fun anEarlierCorrectionCannotReviveTheRootWhoseAudioFailsLaterInThePage() {
        val old = "1".repeat(26)
        val later = "2".repeat(26)
        val revision = "3".repeat(26)
        fun correction(seq: Int, id: String, parent: String, expected: String? = null): JSONObject {
            val record = JSONObject().put("id", id).put("corrects", parent)
            if (expected != null) record.put("context", JSONObject().put("extra", JSONObject().put(
                "conversation_speaker_correction", JSONObject().put("expected_revision_id", expected))))
            return JSONObject().put("kind", "correction").put("seq", seq).put("record", record)
        }
        fun deletion(seq: Int, id: String) = JSONObject().put("kind", "delete").put("seq", seq).put("id", id)
        val rows = listOf(correction(1, "early-child", "revision-based"), correction(2, revision, old),
            correction(3, "independent", later), deletion(4, old), correction(5, "revision-based", later, revision),
            deletion(6, "other"), correction(7, "nested", "on-disk"))
        val persisted = mutableListOf<String>()
        val withdrawals = mutableListOf<String>()
        val scan = RecordingReadAhead()
        pullRecordingChanges({ op, _ ->
            assertEquals("sync", op)
            JSONObject().put("cursor", rows.size).put("more", false).put("changes", JSONArray(rows))
        }, defer = { false }, withdraw = {}, readAhead = scan,
            correctionsOf = { if (old in it) setOf("on-disk") else emptySet() },
            audio = RecordingPageAudio(lock, { page ->
                page.filterIsInstance<RecordChange.Delete>().map { AudioRecordDeletion(it.id, null) }
            }, withdrawals::add) { batch, commit ->
                assertTrue(Thread.holdsLock(lock))
                if (batch.any { it.id == old }) throw UnknownAudioRange("fixture: no owner")
                commit()
            }) { batch ->
            assertTrue(Thread.holdsLock(lock))
            persisted += batch.map {
                when (it) {
                    is RecordChange.Correction -> it.record.getString("id")
                    is RecordChange.Delete -> it.id
                    else -> error("unexpected change")
                }
            }
        }
        assertEquals(listOf("independent", "other"), persisted)
        assertEquals(listOf(old), withdrawals)
        assertTrue(scan.held.containsAll(listOf(old, revision, "revision-based", "early-child", "on-disk", "nested")))
    }

    @Test fun waitingForTheNextRelayPageCannotReleaseAnAlreadyKnownWithdrawalForUpload() {
        val scan = RecordingReadAhead()
        val later = RelayWaiting()
        val initial = JSONObject().put("cursor", 1).put("more", true).put("changes",
            JSONArray().put(JSONObject().put("seq", 1).put("kind", "delete").put("id", "old")))
        assertSame(later, assertThrows(RelayWaiting::class.java) {
            pullRecordingChanges({ op, body ->
                assertEquals("sync", op)
                if (body.getInt("cursor") > 0) throw later
                initial
            }, defer = { false }, deferredAudio = { setOf("old") }, withdraw = {}, readAhead = scan,
                correctionsOf = { setOf("revision") }) { fail() }
        })
        assertEquals(setOf("old", "revision"), scan.held)
        assertEquals(0L, scan.after)
    }

    @Test fun aPreparedRecordingAndItsEditsStayFencedEvenWithoutADeleteOnThisPage() {
        val scan = RecordingReadAhead()
        val rows = listOf("prepared", "stored", "unrelated").mapIndexed { index, root ->
            JSONObject().put("seq", index + 1).put("kind", "correction").put("record",
                JSONObject().put("id", "revision-$root").put("corrects", root))
        }
        val saved = mutableListOf<String>()
        pullRecordingChanges({ op, _ ->
            assertEquals("sync", op)
            JSONObject().put("cursor", 3).put("changes", JSONArray(rows)).put("more", false)
        }, defer = { false }, withdraw = { fail() }, readAhead = scan, fenced = setOf("prepared"),
            correctionsOf = { if ("prepared" in it) setOf("stored") else emptySet() }) { page ->
            saved += page.map { (it as RecordChange.Correction).record.getString("id") }
        }
        assertEquals(listOf("revision-unrelated"), saved)
        assertEquals(setOf("revision-prepared", "revision-stored"), scan.held)
    }

    @Test fun aHeldDeletionDoesNotHideAnOversizedPageOrAcknowledgeIt() {
        assertThrows(IllegalArgumentException::class.java) {
            pullRecordingChanges({ op, body ->
                assertEquals("sync", op)
                val start = body.getInt("cursor")
                val rows = List(if (start == 0) 1 else 201) { index ->
                    JSONObject().put("kind", "delete").put("id", "fixture-$index").put("seq", start + index + 1)
                }
                JSONObject().put("cursor", start + rows.size).put("more", start == 0).put("changes", JSONArray(rows))
            }, defer = { true }, withdraw = { fail() }) { fail() }
        }
    }

    @Test fun longQueuesResumeWithoutSkippingThePendingDeletionWhenItBecomesSafe() {
        val scan = RecordingReadAhead()
        val reads = mutableListOf<Int>()
        val acks = mutableListOf<Int>()
        val seen = mutableSetOf<String>()
        fun round(ready: Boolean) {
            reads.clear()
            pullRecordingChanges({ op, body ->
                val cursor = body.getInt("cursor")
                if (op == "sync.ack") {
                    acks += cursor
                    JSONObject().put("ok", true)
                } else {
                    reads += cursor
                    val row = if (cursor == 9) JSONObject().put("kind", "correction")
                        .put("record", JSONObject().put("id", "child").put("corrects", "old"))
                    else JSONObject().put("kind", "delete").put("id", if (cursor == 0) "old" else "page-" + cursor)
                    JSONObject().put("changes", JSONArray().put(row.put("seq", cursor + 1)))
                        .put("cursor", cursor + 1).put("more", cursor < 10)
                }
            }, defer = { !ready && it.id == "old" }, withdraw = {}, readAhead = scan) { page ->
                for (event in page) seen += when (event) {
                    is RecordChange.Delete -> event.id
                    is RecordChange.Correction -> event.record.getString("id")
                    else -> error("unexpected change")
                }
            }
        }
        round(false)
        assertEquals((0..7).toList(), reads)
        assertTrue(acks.isEmpty())
        round(false)
        assertEquals((8..10).toList(), reads)
        assertTrue("page-10" in seen)
        assertFalse("child" in seen || "old" in seen)
        assertTrue(acks.isEmpty())
        round(true)
        assertEquals((0..10).toList(), reads)
        assertEquals((1..11).toList(), acks)
        assertTrue("old" in seen)
        assertTrue(scan.held.isEmpty())
    }

    @Test fun aDeleteReceiptCountsAllRemovedCorrectionsAndRejectsMalformedNumbers() {
        for (value in listOf(0, 1, 2, 101, 3_000_000_000L)) {
            checkDeleteReceipt(JSONObject().put("deleted", value), 1)
        }
        for (value in listOf(-1, "2", 1.5, true, JSONObject.NULL, Long.MAX_VALUE, null)) {
            assertTrue(runCatching { checkDeleteReceipt(JSONObject().put("deleted", value), 1) }.isFailure)
        }
        for (count in listOf(0, 101)) {
            assertThrows(IllegalArgumentException::class.java) { checkDeleteReceipt(JSONObject().put("deleted", 1), count) }
        }
    }

    @Test fun aSummaryCannotResendWithdrawnTextWhileItsAudioWaits() {
        val upload = SummaryUpload(JSONObject(), true, MAX_ENVELOPE, setOf("old", "revision"))
        val summary = ConversationSummary("fixture", listOf("kept"), 0, 1, "展览", "清单", emptyList())
        assertFalse(upload.add(summary.copy(recordIds = listOf("kept", "old"))))
        assertFalse(upload.add(summary.copy(recordRevisions = mapOf("kept" to "revision"))))
        assertTrue(upload.add(summary))
        assertEquals(1, upload.body.getJSONArray("summaries").length())
    }

    @Test fun anUnavailablePreviousKeyIsNotPermissionToOverwriteTheOriginalProof() {
        val previous = DeviceEnvelope.generate()
        val current = DeviceEnvelope.generate()
        val public = DeviceEnvelope.public(current).base64url()
        val first = DeviceEnvelope.public(previous).base64url() to "fixture-wrapped"
        val invite = Invitation("hub", "展馆", DeviceEnvelope.public(DeviceEnvelope.generate()).base64url(),
            "fixture", emptyList(), Instant.MAX)
        val missing = pairingContinuity(invite, public, null) { _, _ -> error("No saved key") }
        assertNull(missing.proof)
        val unavailable = pairingContinuity(invite, public, first) { _, _ -> throw IOException("fixture: locked") }
        assertFalse(pairBody(invite, current, "手机", unavailable.proof).has("audio_continuity"))
        assertFalse(unavailable.replaceStoredKey)
        val recovered = pairingContinuity(invite, public, first) { _, _ -> previous }
        assertEquals(first.first, recovered.proof?.getString("pk"))
        assertFalse(recovered.replaceStoredKey)
    }

    @Test fun aRefusedPreviousRecorderMayWaitOnlyAfterTheExactOperationFinishedLocally() = runBlocking {
        val destination = SyncDestination("hub", "android-bbbbbbbb")
        val previous = SegmentCursor("android-aaaaaaaa", "recorder", 3, "op")
        val current = SegmentCursor(destination.device, "recorder")
        val completed = SegmentProgress(destination.hub, "op", "scene", 1, "manifest", SegmentPhase.CLEANED, 4)
        val refused = DeviceStatus(403, "audio.cut.pull")
        for (phase in listOf(SegmentPhase.CLEANED, SegmentPhase.ACKED)) {
            val progress = completed.copy(phase = phase)
            val cursors = RecorderCursors(destination, listOf(previous), { null }, { progress })
            val seen = mutableListOf<SegmentCursor>()
            cursors.poll(true) {
                seen += it
                if (it == previous) throw refused
            }
            assertEquals(listOf(previous, current), seen)
            assertFalse(cursors.hasPending())
            cursors.poll(false) { fail() }
            // The receipt and original target remain available for a later authenticated retry.
            seen.clear()
            cursors.poll(true) { seen += it }
            assertEquals(listOf(previous, current), seen)
            val unavailable = DeviceStatus(503, "audio.cut.pull")
            assertSame(unavailable, runCatching { cursors.poll(true) { throw unavailable } }.exceptionOrNull())
            assertSame(refused, runCatching { cursors.poll(true) { if (it == current) throw refused } }.exceptionOrNull())
            val unrelated = DeviceStatus(403, "projection.pull")
            assertSame(unrelated, runCatching { cursors.poll(true) { throw unrelated } }.exceptionOrNull())
        }
        val active = completed.copy(opId = "different", phase = SegmentPhase.PREPARED, seq = 0)
        val unproven = listOf(null, completed.copy(hub = "other"), completed.copy(opId = "other"),
            completed.copy(seq = 0), completed.copy(seq = 5)) +
            SegmentPhase.entries.filterNot { it in setOf(SegmentPhase.CLEANED, SegmentPhase.ACKED) }
                .map { completed.copy(phase = it) }
        val blocked = unproven.map { progress -> RecorderCursors(destination, listOf(previous), { null }, { progress }) } +
            RecorderCursors(destination, listOf(previous), { active }, { completed }) +
            RecorderCursors(destination, listOf(previous.copy(device = destination.device)), { null }, { completed })
        for (cursors in blocked) {
            assertTrue(cursors.hasPending())
            assertSame(refused, runCatching { cursors.poll(true) { throw refused } }.exceptionOrNull())
            assertTrue(runCatching { cursors.poll(false) { fail() } }.exceptionOrNull() is IllegalStateException)
        }
    }
}
