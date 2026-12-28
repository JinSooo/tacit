package top.jinso.tacit.data

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.bouncycastle.crypto.hpke.HPKE
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.audio.AudioLedger
import top.jinso.tacit.audio.EncryptedAudioStore
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.audioPublication
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.LINE_CORRECTION_CONFLICT
import top.jinso.tacit.core.RejectedConversationLine
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.summary.WrittenSummary
import top.jinso.tacit.summary.writePhoneSummary
import top.jinso.tacit.sync.*
import java.io.File
import java.util.UUID

/** Saves at the recordings' current versions, as the phone does once it has read its input. */
private fun Vault.saveOwnSummary(s: ConversationSummary): Boolean =
    summaryInputRevisions(s.recordIds)?.let { saveOwnSummary(s, it) } == true

/** What older versions did with the computer's summaries; this version never stores them. */
@Suppress("UNUSED_PARAMETER")
private fun Vault.saveMacSummaries(destination: SyncDestination, from: Long, to: Long, list: JSONArray) = Unit

/** Compares summaries without the versions the vault stores with them. */
private fun List<ConversationSummary>.plain() = map { it.copy(recordRevisions = null) }

@RunWith(AndroidJUnit4::class)
class TranscriptDeliveryTest {
    private val a = SyncDestination("fixture-hub-a", "android-aebagbaf")
    private val b = SyncDestination("fixture-hub-b", "android-bebagbaf")
    private val aNew = a.copy(device = "android-cebagbaf")

    @Test fun deletingAnIntermediateSentenceVersionErasesAllDependentsLocallyAndFromRemoteChanges() = isolated {
        pair(a)
        for (remote in listOf(false, true)) {
            val root = transcript("deletion-$remote")
            val first = editLine(root, root, "A sentence that only appears in the middle")
            val second = editLine(root, first, "Second draft")
            val third = editLine(root, second, "Final draft")
            val latestWire = JSONObject(requireNotNull(vault.wire(third)))
            val upload = batch(a)
            vault.applyUploadReceipt(a, upload, receipt(upload.size))
            assertTrue(vault.isCurrentConversationRevision(root, third))
            assertTrue(vault.saveOwnSummary(summary(root)))
            if (remote) vault.applyChanges(a, listOf(RecordChange.Delete(first, Sources.CORRECTION, null)))
            else assertEquals(3, vault.delete(first))
            assertTrue(vault.isCurrentConversationRevision(root, root))
            assertFalse(vault.isCurrentConversationRevision(root, third))
            assertTrue(vault.summaries().isEmpty())
            val deleted = setOf(first, second, third)
            assertEquals(if (remote) emptySet<String>() else deleted, vault.pendingDeletes(a).toSet())
            vault.applyChanges(a, listOf(RecordChange.Correction(latestWire), RecordChange.Correction(
                JSONObject(latestWire.toString()).put("id", Ids.next()),
            )))
            for (version in deleted) {
                assertTrue(vault.isRecordDeleted(version))
                assertNull(vault.wire(version))
            }
            assertTrue(vault.corrections(root, includeConflicted = true).isEmpty())
            assertFalse(vault.wire(root)!!.contains("A sentence that only appears in the middle"))
            vault.confirmDeletes(a, deleted.toList())
        }
    }

    @Test fun aRejectedSentenceAndItsDependentEditAreNeverUploadedToAnotherComputer() = isolated {
        pair(a)
        val root = transcript("hub-change")
        val draft = editLine(root, root, "The paper sculpture is outdoors.")
        val pending = batch(a)
        val descendant = editLine(root, draft, "The paper sculpture is by the fountain.")
        val rejection = lineRefusal(pending.indexOf(draft), 409, LINE_CORRECTION_CONFLICT, Ids.next())
        vault.applyUploadReceipt(a, pending, receipt(1).put("rejected", JSONArray(listOf(rejection))))
        assertFalse(vault.isCurrentConversationRevision(root, draft))
        vault.saveSyncConnection(null)
        pair(b)
        assertEquals(listOf(root), batch(b))
        assertNotNull(vault.wire(draft))
        assertNotNull(vault.wire(descendant))
    }

    @Test fun aMailboxConflictWithoutTextWaitsForSyncOnlyOnTheRejectingComputer() = isolated {
        pair(a)
        val root = transcript("offline-conflict")
        val draft = editLine(root, root, "The paper sculpture is outdoors.")
        val current = remoteCorrection(root)
        val pending = batch(a)
        val rejection = lineRefusal(pending.indexOf(draft), 409, LINE_CORRECTION_CONFLICT, current.getString("id"))
        vault.applyUploadReceipt(a, pending, receipt(1).put("rejected", JSONArray(listOf(rejection))))
        val waiting = vault.conflictedConversationLines(root).getValue(0).awaiting
        assertEquals(current.getString("id"), waiting?.revisionId)
        assertNull(waiting?.currentText)

        vault.saveSyncConnection(null)
        assertEquals(RejectedConversationLine("The paper sculpture is outdoors.", null), vault.conflictedConversationLines(root)[0])
        val savedOffline = editLine(root, root, "The paper sculpture is outside.")
        assertEquals(savedOffline, vault.latestCorrection(root)?.id)

        val another = transcript("mailbox-sync")
        val anotherDraft = editLine(another, another, "The folding demo is indoors.")
        val pulled = remoteCorrection(another).put("t_start", "2099-01-01T00:00:00Z")
        pair(a)
        val next = batch(a)
        val nextRejection = lineRefusal(next.indexOf(anotherDraft), 409, LINE_CORRECTION_CONFLICT, pulled.getString("id"))
        vault.applyUploadReceipt(a, next, receipt(next.size - 1).put("rejected", JSONArray(listOf(nextRejection))))
        vault.applyChanges(a, listOf(RecordChange.Correction(pulled)))
        assertEquals(RejectedConversationLine("The folding demo is indoors.", null), vault.conflictedConversationLines(another)[0])
        assertEquals(pulled.getString("body"), vault.latestCorrection(another)?.body)
    }

    @Test fun aSentenceEditReappliesRedactionToAnUntouchedLegacyLine() = isolated {
        val root = transcript("old-redaction")
        val original = "Fold the paper."
        val legacy = "$original\nPassword: 12345678"
        editDatabase {
            execSQL("UPDATE records SET body=?,wire=json_set(wire,'$.body',?) WHERE id=?", arrayOf(legacy, legacy, root))
        }
        val corrected = vault.correctConversationLine(root, TranscriptLineCorrection(root, 0, original), "Fold the card.")
        assertEquals("Fold the card.\nPassword: [已脱敏]", vault.get(corrected)?.body)
        assertEquals(mapOf(0 to original), vault.previousConversationLines(root, requireNotNull(vault.get(corrected))))
    }

    @Test fun aSentenceSaveReportsWhenItsLineOrRootWasRemoved() = isolated {
        val root = transcript("gone-line")
        val oldBody = requireNotNull(vault.get(root)).body + "\nKeep the label."
        val editBase = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", oldBody, method = "manual", corrects = root)))
        val edit = TranscriptLineCorrection(editBase, 1, "Keep the label.")
        val current = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "One remaining sentence.",
            start = requireNotNull(vault.get(editBase)).start + 1, method = "manual", corrects = root)))
        val lineGone = assertThrows(TranscriptLineConflict::class.java) {
            vault.correctConversationLine(root, edit, "Keep the tag.")
        }
        assertEquals(current, lineGone.revisionId)
        assertNull(lineGone.currentText)
        vault.delete(root)
        val rootGone = assertThrows(TranscriptLineConflict::class.java) {
            vault.correctConversationLine(root, edit, "Keep the tag.")
        }
        assertNull(rootGone.revisionId)
        assertNull(rootGone.currentText)
    }

    @Test fun formatAndPermissionRefusalsKeepLocalSentenceTextAndConnectionReasons() = isolated {
        pair(a)
        for ((status, reason) in listOf(400 to "/body fixture format", 403 to "/device fixture owner")) {
            val root = transcript("refusal-$status")
            val corrected = editLine(root, root, "The paper sculpture is outdoors.")
            val batch = batch(a)
            val rejected = lineRefusal(batch.indexOf(corrected), status, reason)
            vault.applyUploadReceipt(a, batch, receipt(batch.size - 1).put("rejected", JSONArray(listOf(rejected))))
            assertEquals(corrected, vault.latestCorrection(root)?.id)
            assertTrue(vault.conflictedConversationLines(root).isEmpty())
            assertEquals(1, vault.rejectedReasons(includeReasons = true)[reason])
            assertTrue(batch(a).isEmpty())
        }
    }

    private fun lineRefusal(index: Int, status: Int, reason: String, revision: String? = null): JSONObject =
        JSONObject().put("index", index).put("status", status).put("errors", JSONArray(listOf(reason))).apply {
            if (revision != null) put("conflict", JSONObject().put("current_revision_id", revision).put("current_text", JSONObject.NULL))
        }

    @Test fun exclusionWithdrawsCachedAndLocalSummariesAcrossUpgradeAndReplay() = isolated {
        pair(a)
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        val withdrawn = transcript("Marsh label")
        val otherPart = transcript("Bottle label")
        val control = transcript("Museum roof")
        val private = transcript("Private recording", private = true)
        val original = vault.wire(withdrawn)
        val oldSummary = summary(withdrawn, otherPart)
        val independent = summary(control)
        vault.saveOwnSummary(oldSummary)
        vault.saveOwnSummary(independent)
        val oldCache = macSummaries(withdrawn)
        vault.saveMacSummaries(a, 0, 100, oldCache)
        val uploaded = batch(a)
        assertTrue(uploaded.containsAll(listOf(withdrawn, otherPart, control)))
        vault.applyUploadReceipt(a, uploaded, receipt(uploaded.size))
        editDatabase { execSQL("DROP TABLE summary_exclusions") }
        assertEquals(setOf(oldSummary, independent), vault.summaries().plain().toSet())

        val change = RecordChange.SummaryExclusion(withdrawn)
        vault.applyChanges(b, listOf(change))
        assertEquals(setOf(oldSummary, independent), vault.summaries().plain().toSet())
        val result = WrittenSummary("Late result", "This should be discarded", emptyList())
        var calls = 0
        runBlocking {
            assertFalse(writePhoneSummary(vault, { vault.summaryExclusions(oldSummary.recordIds).isNotEmpty() }, {
                calls++
                vault.applyChanges(a, listOf(change))
                result
            }) { error("The model completed after the exclusion was applied") })
        }
        assertEquals(listOf(independent), vault.summaries().plain())
        assertTrue(vault.macSummaries().isEmpty())
        assertEquals(original, vault.wire(withdrawn))
        assertEquals("normal", vault.get(withdrawn)?.sensitivity)
        assertEquals("private", vault.get(private)?.sensitivity)
        assertEquals(listOf(independent), vault.unsentSummaries(a).plain())

        reopen()
        vault.applyChanges(a, listOf(change, change))
        vault.saveMacSummaries(a, 0, 100, oldCache)
        assertFalse(vault.saveOwnSummary(oldSummary))
        runBlocking {
            assertFalse(writePhoneSummary(vault, { vault.summaryExclusions(oldSummary.recordIds).isNotEmpty() }, {
                calls++
                result
            }) { error("An excluded group must not regenerate") })
            // A plain stale response keeps the phone's summary and does not exclude a record.
            vault.pushOwnSummaries(a) { _, _ ->
                JSONObject().put("saved", JSONArray()).put("stale", JSONArray(listOf(independent.id)))
            }
        }
        assertEquals(1, calls)
        assertEquals(setOf(withdrawn), vault.summaryExclusions(oldSummary.recordIds + control))
        assertEquals(listOf(independent), vault.summaries().plain())
        assertTrue(vault.unsentSummaries(a).isEmpty())

        // An exclusion that happened after the pull can arrive in the upload response.
        val uploadRace = transcript("Late withdrawal")
        val queued = summary(uploadRace)
        assertTrue(vault.saveOwnSummary(queued))
        assertEquals(listOf(uploadRace), batch(a))
        vault.applyUploadReceipt(a, listOf(uploadRace), receipt(1))
        runBlocking {
            vault.pushOwnSummaries(a) { _, body ->
                assertEquals(queued.id, body.getJSONArray("summaries").getJSONObject(0).getString("id"))
                JSONObject().put("saved", JSONArray()).put("stale", JSONArray(listOf(queued.id)))
                    .put("excluded_record_ids", JSONArray(listOf(uploadRace)))
            }
        }
        assertEquals(setOf(uploadRace), vault.summaryExclusions(listOf(uploadRace)))
        assertEquals(listOf(independent), vault.summaries().plain())

        vault.applyChanges(a, listOf(RecordChange.Delete(withdrawn, Sources.AUDIO, null), change))
        vault.saveMacSummaries(a, 0, 100, oldCache)
        assertNull(vault.get(withdrawn))
        assertNotNull(vault.get(otherPart))
        assertTrue(vault.summaryExclusions(listOf(withdrawn)).isEmpty())
        assertTrue(vault.macSummaries().isEmpty())
        assertFalse(vault.saveOwnSummary(oldSummary))
    }

    @Test fun excludedReplayStaysPendingOnOlderHubAndKeepsItsGuardAcrossRestart() = isolated {
        val withdrawn = transcript("Closed exhibit")
        val control = transcript("Open exhibit")
        val private = transcript("Private exhibit", private = true)
        pair(a)
        val correction = correct(withdrawn)
        // The private original belongs to its first hub and must not follow the phone to another one.
        val original = listOf(withdrawn, control, private, correction)
        assertEquals(original, batch(a))
        vault.applyUploadReceipt(a, original, receipt(original.size))
        vault.applyChanges(a, listOf(RecordChange.SummaryExclusion(withdrawn)))

        vault.saveSyncConnection(null)
        pair(b)
        val batch = vault.uploadBatch(b)
        assertEquals(listOf(withdrawn, control, correction), batch.map { it.first })
        assertEquals(setOf(withdrawn, correction), guardedUploadIds(batch))
        assertFalse(vault.wire(withdrawn)!!.contains("distill_excluded"))
        assertNotNull(vault.get(private))
        // The old Hub's record-v1 validator rejects the guarded rows and accepts the control.
        assertEquals(setOf(withdrawn, correction), vault.applyUploadReceipt(b, batch.map { it.first }, receipt(1, 0, 2), guardedUploadIds(batch)))
        reopen()
        assertTrue(vault.rejectedReasons(true).isEmpty())
        assertEquals(2, vault.pendingCount())
        val retry = vault.uploadBatch(b)
        assertEquals(listOf(withdrawn, correction), retry.map { it.first })
        assertEquals(setOf(withdrawn, correction), guardedUploadIds(retry))
        val confirmed = receipt(0).put("duplicates", 2).put("summary_exclusions", true)
        assertTrue(vault.applyUploadReceipt(b, retry.map { it.first }, confirmed, guardedUploadIds(retry)).isEmpty())
        assertTrue(vault.uploadBatch(b).isEmpty())
        assertEquals(setOf(withdrawn), vault.summaryExclusions(listOf(withdrawn, control)))
    }

    @Test fun exclusionLearnedElsewhereReachesAHubThatAlreadyHasTheRecording() = isolated {
        val withdrawn = transcript("Closed exhibit")
        val control = transcript("Open exhibit")
        pair(b)
        assertEquals(listOf(withdrawn, control), batch(b))
        vault.applyUploadReceipt(b, listOf(withdrawn, control), receipt(2))
        vault.saveSyncConnection(null)
        pair(a)
        assertEquals(listOf(withdrawn, control), batch(a))
        vault.applyUploadReceipt(a, listOf(withdrawn, control), receipt(2))
        vault.applyChanges(a, listOf(RecordChange.SummaryExclusion(withdrawn)))
        assertTrue(batch(a).isEmpty())

        vault.saveSyncConnection(null)
        pair(b)
        reopen()
        val retry = vault.uploadBatch(b)
        assertEquals(listOf(withdrawn), retry.map { it.first })
        assertEquals(setOf(withdrawn), guardedUploadIds(retry))
        val merged = receipt(0).put("duplicates", 1).put("summary_exclusions", true)
        assertTrue(vault.applyUploadReceipt(b, listOf(withdrawn), merged, guardedUploadIds(retry)).isEmpty())
        // The hub echoes its new mark. That must not queue the recording for the first hub again.
        vault.applyChanges(b, listOf(RecordChange.SummaryExclusion(withdrawn)))
        assertTrue(batch(b).isEmpty())
        vault.saveSyncConnection(null)
        pair(a)
        assertTrue(batch(a).isEmpty())
    }

    @Test fun exclusionChosenOnThePhoneReachesEveryHubThatHasTheRecording() = isolated {
        val withdrawn = transcript("Closed exhibit")
        val control = transcript("Open exhibit")
        for (hub in listOf(b, a)) {
            vault.saveSyncConnection(null)
            pair(hub)
            assertEquals(listOf(withdrawn, control), batch(hub))
            vault.applyUploadReceipt(hub, listOf(withdrawn, control), receipt(2))
        }
        val original = vault.wire(withdrawn)
        vault.saveOwnSummary(summary(withdrawn, control))
        vault.excludeFromSummaries(listOf(withdrawn))
        assertTrue(vault.summaries().isEmpty())
        assertEquals(original, vault.wire(withdrawn))

        for (hub in listOf(a, b)) {
            if (hub == b) { vault.saveSyncConnection(null); pair(b) }
            reopen()
            val retry = vault.uploadBatch(hub)
            assertEquals(listOf(withdrawn), retry.map { it.first })
            assertEquals(setOf(withdrawn), guardedUploadIds(retry))
            val merged = receipt(0).put("duplicates", 1).put("summary_exclusions", true)
            assertTrue(vault.applyUploadReceipt(hub, listOf(withdrawn), merged, guardedUploadIds(retry)).isEmpty())
            vault.excludeFromSummaries(listOf(withdrawn))
            vault.applyChanges(hub, listOf(RecordChange.SummaryExclusion(withdrawn)))
            assertTrue(batch(hub).isEmpty())
        }
    }

    @Test fun exclusionReachesTheHubThatReceivedTheRecordingBeforeDeliveryTracking() = isolated {
        pair(a)
        val old = transcript("Closed exhibit")
        val control = transcript("Open exhibit")
        val connection = JSONObject().put("hub", a.hub).put("device", a.device)
        oldSchema {
            for (id in listOf(old, control)) execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(id))
            execSQL("UPDATE sync_connection SET data=? WHERE slot=1", arrayOf(connection.toString()))
        }
        assertTrue(batch(a).isEmpty())
        vault.excludeFromSummaries(listOf(old))
        val retry = vault.uploadBatch(a)
        assertEquals(listOf(old), retry.map { it.first })
        assertEquals(setOf(old), guardedUploadIds(retry))
    }

    @Test fun deletingOnlyTheSilentEndOfAPublicationAlsoWithdrawsItsSpeakerSample() = isolated {
        val store = EncryptedAudioStore(context)
        val start = 1_700_000_000_000L
        val original = ShortArray(30 * SAMPLE_RATE).apply { fill(1234, SAMPLE_RATE, 5 * SAMPLE_RATE) }
        val id = store.add(original, start, captureRun = "run")
        val scene = "demo"
        store.addConversation(JSONObject().put("id", scene).put("labels", JSONObject().put("v", 1)))
        val line = JSONObject().put("speaker", "v").put("start", SAMPLE_RATE).put("length", 4 * SAMPLE_RATE)
            .put("text", "纸船在漂流")
        val clip = store.clip(id)!!.put("conversation", scene).put("analyzed", true)
            .put("utterances", JSONArray().put(line))
        val publication = audioPublication(clip, listOf(line), java.time.ZoneOffset.UTC) { "对方" }!!
        val record = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", publication.body, publication.start,
            publication.end, sourceRef = "audio:$id", method = "asr")))
        AudioLedger(store).persistTranscript(clip, record)
        line.remove("text")
        line.put("record", record).put("done", true)
        store.save(clip)
        assertEquals(start + 5_000, store.transcript(record)!!.getLong("end"))
        assertEquals(start + 30_000, publication.end)
        fun remove(from: Long) = vault.deleteRecordings(from, from + 900_000) { selected, matchRef ->
            assertTrue(EncryptedAudioStore(context).deleteBetween(from, from + 900_000, selected, matchRef))
        }
        assertTrue(remove(start + 30_000).isEmpty())
        assertEquals(64_000, EncryptedAudioStore(context).pcm(id).count { it != 0f })
        assertEquals(setOf(record), remove(start + 20_000))
        assertTrue(remove(start + 20_000).isEmpty())
        val reopened = EncryptedAudioStore(context)
        assertFalse(reopened.hasStoredPcm(id))
        assertNull(reopened.transcript(record))
        assertNull(reopened.clip(id))
        assertNull(vault.get(record))
    }

    // Crash between the history commit and savePublication. Only the source reference connects the two stores.
    @Test fun deletingDuringPublicationAlsoErasesThePreparedDraftAndSamplesAfterRestart() = isolated {
        val start = 1_700_000_000_000L
        val from = start + 20_000
        val store = EncryptedAudioStore(context)
        val scene = "cardboard"
        store.addConversation(JSONObject().put("id", scene).put("labels", JSONObject().put("v", 1)))
        fun capture(at: Long): JSONObject {
            val pcm = ShortArray(30 * SAMPLE_RATE).apply { fill(1234, SAMPLE_RATE, 5 * SAMPLE_RATE) }
            val id = store.add(pcm, at, captureRun = "run")
            val line = JSONObject().put("speaker", "v").put("start", SAMPLE_RATE).put("length", 4 * SAMPLE_RATE)
                .put("text", "纸盒里的沙漏")
            val clip = store.clip(id)!!.put("conversation", scene).put("analyzed", true)
                .put("utterances", JSONArray().put(line)).put("textPrepared", true)
            store.saveClip(clip)
            return clip
        }
        val earlier = capture(start - 45_000).getString("id")
        val clip = capture(start)
        val id = clip.getString("id")
        val line = clip.getJSONArray("utterances").getJSONObject(0)
        val publication = audioPublication(clip, listOf(line), java.time.ZoneOffset.UTC) { "对方" }!!
        val record = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", publication.body, start,
            publication.end, sourceRef = "audio:$id", method = "asr")))
        assertEquals(start + 30_000, publication.end)
        assertNull(EncryptedAudioStore(context).transcript(record))
        repeat(2) {
            val withdrawn = vault.deleteRecordings(from, from + 900_000) { selected, matchRef ->
                assertTrue(EncryptedAudioStore(context).deleteBetween(from, from + 900_000, selected, matchRef))
            }
            assertEquals(if (it == 0) setOf(record) else emptySet<String>(), withdrawn)
            val reopened = EncryptedAudioStore(context)
            assertNull(vault.get(record))
            assertEquals(64_000, reopened.pcm(earlier).count { sample -> sample != 0f })
            assertFalse(reopened.hasStoredPcm(id))
            assertNull(reopened.clip(id))
        }
    }

    @Test fun deletingAnAcceptedDraftBeforeRepublishingUsesOnlyItsLocalSource() = isolated {
        pair(a)
        val store = EncryptedAudioStore(context)
        val at = 1_700_000_000_000L
        val scene = "lanterns"
        store.addConversation(JSONObject().put("id", scene).put("labels", JSONObject().put("v", 1)))
        fun prepared(text: String): Pair<String, String> {
            val id = store.add(ShortArray(SAMPLE_RATE) { 73 }, at, captureRun = "run")
            val row = JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", "v").put("text", text)
            val clip = store.clip(id)!!.put("conversation", scene).put("analyzed", true)
                .put("utterances", JSONArray().put(row)).put("textPrepared", true)
            store.saveClip(clip)
            val publication = audioPublication(clip, listOf(row), java.time.ZoneOffset.UTC) { "对方" }!!
            val record = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", publication.body, at,
                publication.end, sourceRef = "audio:$id", method = "asr")))
            // Stop at the crash boundary before the index can persist the record ID or a transcript.
            return record to id
        }
        val detail = prepared("蓝色纸灯")
        val synced = prepared("紫色纸灯")
        val queued = prepared("绿色纸灯")
        val other = prepared("橙色纸灯")
        prefs.setEnabled(Sources.AUDIO, false)
        reopen()
        val restarted = EncryptedAudioStore(context)
        assertTrue(restarted.transcripts().isEmpty())
        assertTrue(restarted.clips().all { it.getBoolean("textPrepared") &&
            !it.getJSONArray("utterances").getJSONObject(0).has("record") })
        assertTrue(restarted.indexText().contains("蓝色纸灯"))
        restarted.deleteRecord(vault.localAudioDeletion(detail.first), vault::audioSourceRef)
        assertEquals(1, vault.delete(detail.first))
        val changes = listOf(RecordChange.Delete(synced.first, Sources.AUDIO, null))
        val request = vault.audioDeletionsFor(changes).single()
        assertEquals(request, vault.audioDeletionsFor(listOf(RecordChange.Delete(synced.first, null, null))).single())
        assertTrue(vault.audioDeletionsFor(listOf(RecordChange.Delete(Ids.next(), null, request.sourceRef))).isEmpty())
        restarted.deleteRecord(request, vault::audioSourceRef)
        vault.applyChanges(a, changes)
        vault.deleteLocalActivityRecords(setOf(queued.first))
        reopen()
        val pending = vault.pendingActivityAudio().single()
        val ids = setOf(pending.id)
        val retry = EncryptedAudioStore(context)
        retry.deleteRecords(ids) { vault.audioSourceRef(it) == pending.sourceRef }
        vault.finishActivityAudioDeletion(ids)
        reopen()
        val done = EncryptedAudioStore(context)
        assertEquals(listOf(other.second), done.clips().map { it.getString("id") })
        assertTrue(done.indexText().contains("橙色纸灯"))
        assertArrayEquals(FloatArray(SAMPLE_RATE) { 73 / 32768f }, done.pcm(other.second), 0f)
        assertNotNull(vault.get(other.first))
        for ((record, clip) in listOf(detail, synced, queued)) {
            assertTrue(vault.isRecordDeleted(record))
            assertFalse(done.hasStoredPcm(clip))
            assertNull(done.clip(clip))
        }
        assertTrue(vault.pendingActivityAudio().isEmpty())
    }

    @Test fun deletingAPeriodRemovesItsTranscriptsEditsAndSummariesHereAndOnTheHub() = isolated {
        fun at(label: String, start: Long, end: Long) = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", label,
            start = start, end = end, sourceRef = "audio:$label", method = "asr")))
        pair(a)
        val before = at("Before", 0, 1_000)
        val across = at("Across the start", 500, 1_500)
        val inside = at("Inside", 2_000, 3_000)
        val after = at("After", 4_000, 5_000)
        val edit = correct(inside)
        val ids = listOf(before, across, inside, after, edit)
        assertEquals(ids, batch(a))
        vault.applyUploadReceipt(a, ids, receipt(ids.size))
        vault.saveOwnSummary(summary(before, inside))

        val gone = setOf(across, inside, edit)
        assertThrows(IllegalStateException::class.java) {
            vault.deleteRecordings(1_000, 4_000) { _, _ -> error("Audio cleanup interrupted") }
        }
        assertEquals(ids.toSet(), vault.list().map { it.id }.toSet())
        assertTrue(vault.pendingDeletes(a).isEmpty())
        val selected = mutableListOf<Set<String>>()
        assertEquals(gone, vault.deleteRecordings(1_000, 4_000) { ids, _ -> selected.add(ids) })
        assertEquals(listOf(setOf(across, inside)), selected)
        assertEquals(setOf(before, after), vault.list().map { it.id }.toSet())
        assertEquals(gone, vault.pendingDeletes(a).toSet())
        assertTrue(vault.summaries().isEmpty())
        // A late transcription of the same clip cannot bring the text back.
        assertNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", "Inside", start = 2_000, end = 3_000, sourceRef = "audio:Inside", method = "asr")))
        assertTrue(vault.deleteRecordings(1_000, 4_000) { ids, _ -> selected.add(ids) }.isEmpty())
        assertEquals(listOf(setOf(across, inside), emptySet()), selected)
    }

    @Test fun deletingWhatTheSameComputerReceivedBeforePairingAgainStillTellsIt() = isolated {
        pair(a)
        val old = transcript("sent-before-pairing-again")
        val edit = correct(old)
        assertEquals(listOf(old, edit), batch(a))
        vault.applyUploadReceipt(a, listOf(old, edit), receipt(2))
        vault.saveSyncConnection(null)
        pair(b)
        val elsewhere = transcript("sent-only-to-another-computer")
        val sentToB = batch(b)
        assertTrue(elsewhere in sentToB)
        vault.applyUploadReceipt(b, sentToB, receipt(sentToB.size))
        vault.saveSyncConnection(null)
        pair(aNew)
        val unsent = transcript("never-sent")

        assertEquals(2, vault.delete(old))
        assertEquals(1, vault.delete(unsent))
        assertEquals(1, vault.delete(elsewhere))
        assertEquals(setOf(old, edit), vault.pendingDeletes(aNew).toSet())
    }

    @Test fun remembersLegacyPairingKeyAfterRemovalWithoutReusingItForAnotherHub() = isolated {
        val legacy = connection(a).put("public", "fixture-public").put("private", "fixture-wrapped")
        editDatabase { execSQL("INSERT INTO sync_connection VALUES(1,?)", arrayOf(legacy.toString())) }
        vault.saveSyncConnection(JSONObject(legacy.toString()).put("removed", true).apply { remove("private") })
        reopen()
        assertEquals("fixture-public" to "fixture-wrapped", vault.pairingKey(a.hub))
        assertNull(vault.pairingKey(b.hub))
        pair(b)
        assertEquals("fixture-public" to "fixture-wrapped", vault.pairingKey(a.hub))
    }

    @Test fun resendsOnlyLocalTranscriptsAndWaitsForEveryReceiptBeforePushingTheSummary() = isolated {
        val first = transcript("first")
        val second = transcript("second")
        val rejected = transcript("rejected")
        val note = note("Old note")
        val summary = summary(first, second)
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        pair(a)
        val correction = correct(first)
        val chained = correct(correction)
        // An edit withdraws summaries written from older text, so this one is written from the corrected transcript.
        vault.saveOwnSummary(summary)
        assertEquals(listOf(first, second, rejected, note, correction, chained), batch(a))
        vault.applyUploadReceipt(a, listOf(first, second, rejected, note, correction, chained), receipt(5, 2))
        val sentToA = vault.unsentSummaries(a)
        assertEquals(listOf(summary.id), push(a))
        assertEquals(mapOf("Fixture rejection" to 1), vault.rejectedReasons(true))
        val aOnly = note("Still waiting at A")
        vault.saveSyncConnection(null)
        pair(b)
        reopen()
        assertEquals(5, vault.pendingCount())
        assertEquals(listOf(first, second, rejected, correction, chained), batch(b))
        assertEquals(b.device, vault.uploadBatch(b).first().second.getString("device"))
        assertEquals(prefs.device, JSONObject(vault.wire(first)!!).getString("device"))
        assertTrue(vault.rejectedReasons(true).isEmpty())
        assertTrue(push(b).isEmpty())

        // A stale response cannot advance B's receipt, even for exactly the same record IDs.
        vault.applyUploadReceipt(a, listOf(first, second), receipt(2))
        vault.markSummariesSent(a, sentToA, setOf(summary.id))
        assertTrue(push(b).isEmpty())
        vault.applyUploadReceipt(b, listOf(first, rejected), receipt(1, 1))
        assertEquals(listOf(second, correction, chained), batch(b))
        assertTrue(push(b).isEmpty())
        vault.applyUploadReceipt(b, listOf(second, correction, chained), receipt(3))
        vault.saveSummaryModel(JSONObject().put("enabled", false))
        assertTrue(push(b).isEmpty())
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        assertEquals(listOf(summary.id), push(b))
        assertTrue(push(b).isEmpty())

        vault.saveSyncConnection(null)
        pair(aNew)
        assertEquals(listOf(aOnly), batch(aNew))
        assertEquals(mapOf("Fixture rejection" to 1), vault.rejectedReasons(true))
        assertTrue(push(aNew).isEmpty())
    }

    @Test fun dropsOldConnectionStateAndKeepsPulledCorrectionsAndDerivedSummariesLocalToTheirHub() = isolated {
        pair(a)
        val deleted = transcript("delete-while-sending")
        val keep = transcript("keep")
        val deleteAtB = transcript("delete-at-b")
        val neverSentToB = transcript("only-at-a")
        val remote = remoteCorrection(keep)
        vault.applyChanges(a, listOf(RecordChange.Correction(remote)))
        val localChildOfRemote = correct(remote.getString("id"))
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        val own = summary(keep)
        vault.saveOwnSummary(own)
        assertEquals(listOf(deleted, keep, deleteAtB, neverSentToB), batch(a))
        vault.applyUploadReceipt(a, listOf(keep, deleteAtB, neverSentToB), receipt(3))
        vault.saveMacSummaries(a, 0, 100, macSummaries(neverSentToB))
        // Computer summaries are no longer cached on the phone.
        assertTrue(vault.macSummaries().isEmpty())
        assertEquals(1, vault.delete(deleted))
        assertEquals(listOf(deleted), vault.pendingDeletes(a))
        assertTrue(vault.pendingDeletes(a, setOf(deleted)).isEmpty())
        assertFalse(vault.canRetryUpload(a, deleted))

        vault.saveSyncConnection(connection(a).put("removed", true))
        assertTrue(vault.macSummaries().isEmpty())
        pair(b)
        assertTrue(vault.pendingDeletes(b).isEmpty())
        vault.delete(neverSentToB)
        assertTrue(vault.pendingDeletes(b).isEmpty())
        assertEquals(listOf(keep, deleteAtB), batch(b))
        vault.applyChanges(a, listOf(RecordChange.Delete(keep, null, null)))
        vault.saveMacSummaries(a, 0, 100, macSummaries(keep))
        assertNotNull(vault.get(keep))
        assertTrue(vault.macSummaries().isEmpty())
        vault.applyUploadReceipt(b, listOf(keep), receipt(1))
        assertNotNull(vault.get(remote.getString("id")))
        assertNotNull(vault.get(localChildOfRemote))
        assertTrue(push(b).isEmpty())
        vault.delete(deleteAtB)
        vault.confirmDeletes(a, listOf(deleteAtB))
        assertEquals(listOf(deleteAtB), vault.pendingDeletes(b))
        vault.applyUploadReceipt(b, listOf(deleteAtB), receipt(1))
        assertEquals(listOf(deleteAtB), vault.pendingDeletes(b))
        vault.confirmDeletes(b, listOf(deleteAtB))
        assertTrue(vault.pendingDeletes(b).isEmpty())
        assertTrue(vault.isRecordDeleted(deleted))
        assertTrue(vault.isRecordDeleted(deleteAtB))
        assertTrue(batch(b).isEmpty())
    }

    @Test fun changingComputersKeepsPrivateTranscriptFamiliesAndTheirSummariesAtTheirSource() = isolated {
        pair(a)
        val share = transcript("public-control")
        val privateRoot = transcript("private-at-capture", private = true)
        val markedOnPhone = transcript("marked-on-phone")
        val markedOnDesktop = transcript("marked-on-desktop")
        val localVersion = correct(markedOnDesktop)
        val localPrivate = correct(markedOnPhone, private = true)
        val atA = batch(a)
        assertEquals(listOf(share, privateRoot, markedOnPhone, markedOnDesktop, localVersion, localPrivate), atA)
        vault.applyUploadReceipt(a, atA, receipt(atA.size))
        val desktopPrivate = remoteCorrection(localVersion).put("sensitivity", "private")
        vault.applyChanges(a, listOf(RecordChange.Correction(desktopPrivate)))
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        vault.saveOwnSummary(summary(markedOnPhone))
        assertTrue(push(a).isEmpty())
        vault.saveSyncConnection(null)
        pair(b)
        reopen()
        assertEquals(1, vault.pendingCount())
        assertEquals(listOf(share), batch(b))
        assertFalse(vault.canRetryUpload(b, markedOnDesktop))
        assertTrue(push(b).isEmpty())
        assertEquals("private", vault.get(privateRoot)?.sensitivity)
        assertEquals("private", vault.get(desktopPrivate.getString("id"))?.sensitivity)
    }

    @Test fun aPrivateEditCanReachItsComputerOnceThatComputerHasTheOriginal() = isolated {
        pair(a)
        val id = transcript("in-flight")
        assertEquals(listOf(id), batch(a))
        vault.applyUploadReceipt(a, listOf(id), receipt(1))
        vault.saveSyncConnection(null)
        pair(b)
        assertEquals(listOf(id), batch(b))
        val edit = correct(id, private = true)
        assertFalse(vault.canRetryUpload(b, id))
        assertTrue(batch(b).isEmpty())
        vault.applyUploadReceipt(b, listOf(id), receipt(1))
        assertEquals(listOf(edit), batch(b))
        vault.saveOwnSummary(summary(id))
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        assertTrue(push(b).isEmpty())
    }

    @Test fun aKnownComputerCanRespondToItsOwnEditAfterThePhonePairsAgain() = isolated {
        pair(a)
        val original = transcript("confirmed-at-both")
        assertEquals(listOf(original), batch(a))
        vault.applyUploadReceipt(a, listOf(original), receipt(1))
        vault.saveSyncConnection(null)
        pair(b)
        assertEquals(listOf(original), batch(b))
        vault.applyUploadReceipt(b, listOf(original), receipt(1))
        vault.saveSyncConnection(null)
        val again = b.copy(device = "android-debagbaf")
        pair(again)
        val forB = correct(original, private = true)
        assertEquals(listOf(forB), batch(again))
        vault.applyUploadReceipt(b, listOf(forB), receipt(1))
        assertTrue(vault.canRetryUpload(again, forB))
        val reason = "/corrects 必须指向本设备的记录"
        vault.applyReceipt(again, listOf(forB), mapOf(0 to reason))
        assertEquals(mapOf(reason to 1), vault.rejectedReasons(true))
        assertTrue(batch(again).isEmpty())

        vault.saveSyncConnection(null)
        pair(a)
        val forA = correct(original, private = true)
        assertEquals(listOf(forA), batch(a))
        assertTrue(vault.rejectedReasons(true).isEmpty())
    }

    @Test fun ordinaryEditsReachTheirOwnHubWhenAnotherHubHasAPrivateSibling() = isolated {
        pair(a)
        val original = transcript("two-holders")
        assertEquals(listOf(original), batch(a))
        vault.applyUploadReceipt(a, listOf(original), receipt(1))
        vault.saveSyncConnection(null)
        pair(b)
        assertEquals(listOf(original), batch(b))
        vault.applyUploadReceipt(b, listOf(original), receipt(1))
        val privateAtB = correct(original, private = true)
        assertEquals(listOf(privateAtB), batch(b))
        vault.applyUploadReceipt(b, listOf(privateAtB), receipt(1))

        vault.saveSyncConnection(null)
        pair(a)
        val ordinaryAtA = correct(original)
        val privateAtA = correct(original, private = true)
        val followUpAtA = correct(privateAtA)
        assertEquals(listOf(ordinaryAtA, privateAtA), batch(a))
        vault.applyUploadReceipt(a, listOf(ordinaryAtA, privateAtA), receipt(2))
        assertEquals(listOf(followUpAtA), batch(a))
        vault.applyUploadReceipt(a, listOf(followUpAtA), receipt(1))

        vault.saveSyncConnection(null)
        pair(b)
        assertTrue(batch(b).isEmpty())
        vault.saveSyncConnection(null)
        val newHub = SyncDestination("fixture-hub-c", "android-cebagbaf")
        pair(newHub)
        assertEquals(0, vault.pendingCount())
        assertTrue(batch(newHub).isEmpty())
    }

    @Test fun offlineEditsFollowTheirParentThroughAnIntermediatePairing() = isolated {
        pair(a)
        val received = transcript("already-at-a")
        assertEquals(listOf(received), batch(a))
        vault.applyUploadReceipt(a, listOf(received), receipt(1))
        val waiting = transcript("queued-at-a")
        vault.saveSyncConnection(connection(a).put("removed", true))
        val edit = correct(received, private = true)
        val nested = correct(edit)
        val otherEdit = correct(waiting, private = true)
        val fresh = transcript("first-delivery")
        val freshEdit = correct(fresh, private = true)
        reopen()
        pair(b)
        assertEquals(listOf(fresh, freshEdit), batch(b))
        vault.applyUploadReceipt(b, listOf(fresh, freshEdit), receipt(2))
        vault.saveSyncConnection(null)
        pair(aNew)
        assertEquals(listOf(waiting, edit, nested, otherEdit), batch(aNew))
    }

    @Test fun legacyTranscriptGetsAKnownDestinationFromItsFirstAuthenticatedReceipt() = isolated {
        val old = transcript("old-receipt-with-no-hub")
        oldSchema { execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(old)) }
        pair(b)
        assertEquals(listOf(old), batch(b))
        vault.applyUploadReceipt(b, listOf(old), receipt(1))
        vault.saveSyncConnection(null)
        val offline = correct(old, private = true)
        pair(a)
        assertTrue(batch(a).isEmpty())
        vault.saveSyncConnection(null)
        val newB = b.copy(device = "android-debagbaf")
        pair(newB)
        assertEquals(listOf(offline), batch(newB))
    }

    @Test fun upgradeKeepsLegacyPrivateReceiptsAndUnattributedPrivacyEditsOffANewHub() = isolated {
        pair(a)
        val plain = transcript("legacy-public-control")
        val privateRoot = transcript("legacy-private", private = true)
        val changed = transcript("legacy-changed-on-a")
        val edit = remoteCorrection(changed).put("sensitivity", "private")
        vault.applyChanges(a, listOf(RecordChange.Correction(edit)))
        oldSchema {
            for (id in listOf(plain, privateRoot, changed))
                execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(id))
        }
        vault.saveSyncConnection(null)
        pair(b)
        assertEquals(1, vault.pendingCount())
        assertEquals(listOf(plain), batch(b))
    }

    @Test fun recordsCreatedAfterRemovalWaitForTheNextPairingEvenDuringUpgrade() = isolated {
        pair(a)
        val assignedToA = note("Already waiting at A")
        vault.saveSyncConnection(connection(a).put("removed", true))
        val offline = note("Created while removed")
        val edit = correct(offline)
        pair(b)
        assertEquals(listOf(offline, edit), batch(b))
        assertNotNull(vault.get(assignedToA))

        vault.saveSyncConnection(connection(b).put("removed", true))
        val beforeUpgrade = note("Created offline before upgrade")
        oldSchema {
            for (id in listOf(assignedToA, offline, edit))
                execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(id))
        }
        pair(aNew)
        assertEquals(listOf(beforeUpgrade), batch(aNew))
    }

    @Test fun oldPairedVaultDoesNotGuessWhichHubSentLegacyReceipts() = isolated {
        pair(b)
        val old = transcript("legacy-confirmed")
        val oldCorrection = correct(old)
        val oldDeleted = transcript("legacy-delete")
        val refused = transcript("legacy-rejected")
        val oldNote = note("Legacy note")
        val oldUsage = note("Legacy usage fixture")
        val oldCapture = transcript("frozen-capture")
        val legacyRemoteRoot = transcript("legacy-remote-correction")
        val oldRemote = remoteCorrection(legacyRemoteRoot)
        vault.applyChanges(b, listOf(RecordChange.Correction(oldRemote)))
        val stillQueued = transcript("was-already-queued")
        val summary = summary(old)
        vault.saveOwnSummary(summary)
        val fromRemote = summary(legacyRemoteRoot)
        vault.saveOwnSummary(fromRemote)
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        vault.saveMacSummaries(b, 0, 100, macSummaries(old))
        val oldJournal = JSONObject().put("relayJournal", JSONObject()
            .put("queued-summary", JSONObject().put("op", "conversations.put").put("ids", JSONArray()))
            .put("queued-record", JSONObject().put("op", "ingest").put("ids", JSONArray(listOf(stillQueued)))))
            .put("hub", b.hub).put("device", b.device)
        oldSchema {
            execSQL("UPDATE records SET capture_scope=0 WHERE id=?", arrayOf(oldCapture))
            execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(old))
            execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(oldCorrection))
            execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(oldDeleted))
            execSQL("INSERT INTO sync_records VALUES(?,'rejected','unknown origin')", arrayOf(refused))
            execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(oldNote))
            execSQL("UPDATE records SET source=?,wire=json_set(wire,'$.source',?) WHERE id=?", arrayOf(Sources.USAGE, Sources.USAGE, oldUsage))
            execSQL("UPDATE own_summaries SET sent=1 WHERE id=?", arrayOf(summary.id))
            execSQL("UPDATE sync_connection SET data=? WHERE slot=1", arrayOf(oldJournal.toString()))
        }
        assertTrue(vault.macSummaries().isEmpty())
        assertTrue(vault.rejectedReasons(true).isEmpty())
        assertEquals(listOf("queued-record"), vault.syncConnection()!!.getJSONObject("relayJournal").keys().asSequence().toList())
        assertTrue(vault.canRetryUpload(b, stillQueued))
        assertEquals(listOf(oldUsage, legacyRemoteRoot, stillQueued), batch(b))
        assertTrue(push(b).isEmpty())
        vault.applyUploadReceipt(b, listOf(stillQueued), receipt(1))
        vault.delete(oldDeleted)
        assertEquals(listOf(oldDeleted), vault.pendingDeletes(b))

        vault.saveSyncConnection(null)
        val next = a.copy(device = b.device) // Hub-issued phone IDs are only unique within one hub.
        pair(next)
        assertTrue(vault.pendingDeletes(next).isEmpty())
        assertEquals(listOf(old, oldCorrection, refused, legacyRemoteRoot, stillQueued), batch(next))
        vault.applyUploadReceipt(next, listOf(old, oldCorrection, refused, legacyRemoteRoot, stillQueued), receipt(5))
        assertEquals(listOf(summary.id), push(next))
        assertNotNull(vault.get(oldCapture))
        assertNotNull(vault.get(oldNote))
        assertNotNull(vault.get(oldRemote.getString("id")))
    }

    @Test fun oldUnboundVaultPreservesFirstPairingAndOnlyReopensEligibleLegacyReceipts() = isolated {
        val old = transcript("eligible-legacy")
        val queued = transcript("offline-legacy")
        val oldNote = note("Already sent without a known destination")
        val queuedNote = note("Never sent")
        oldSchema {
            execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(old))
            execSQL("INSERT INTO sync_records VALUES(?,'confirmed',NULL)", arrayOf(oldNote))
        }
        assertNull(vault.syncConnection())
        assertTrue(batch(a).isEmpty())
        pair(a)
        assertEquals(listOf(old, queued, queuedNote), batch(a))
    }

    @Test fun relayNonceAndAuthenticatedLateReceiptStayWithTheirPairingAfterReopen() = isolated {
        val phone = DeviceEnvelope.generate()
        val hubA = DeviceEnvelope.generate()
        val hubB = DeviceEnvelope.generate()
        val publicA = DeviceEnvelope.public(hubA).base64url()
        val publicB = DeviceEnvelope.public(hubB).base64url()
        val configA = mailbox(1)
        val configB = mailbox(4)
        val id = transcript("relay")
        val summary = summary(id)
        vault.saveOwnSummary(summary)
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        pair(a, configA)
        val journalA = journal()
        val protocolA = DeviceMessages(publicA, phone, a.device)
        val batchA = vault.uploadBatch(a)
        val uploadA = requireNotNull(relayUpload(protocolA, batchA, DEFAULT_MESSAGE_BYTES))
        journalA.track(configA.down, uploadA.request, "ingest", listOf(id), null)
        val fakeA = FakeRelay(configA, sealReply(uploadA.request.nonce, phone, hubA, receipt(1)), uploadA.request.nonce)
        val exchangeA = RelayExchange(protocolA, journalA, fakeA.mailbox, { delivery, body ->
            vault.applyUploadReceipt(a, delivery.ids, body)
        })

        vault.saveSyncConnection(null)
        pair(b, configB)
        reopen()
        val journalB = journal()
        val protocolB = DeviceMessages(publicB, phone, b.device)
        assertTrue(journalB.inFlight("ingest").isEmpty())
        val batchB = vault.uploadBatch(b)
        assertEquals(listOf(id), batchB.map { it.first })
        val uploadB = requireNotNull(relayUpload(protocolB, batchB, DEFAULT_MESSAGE_BYTES))
        journalB.track(configB.down, uploadB.request, "ingest", listOf(id), null)
        assertTrue(vault.uploadBatch(b, journalB.inFlight("ingest")).isEmpty())
        exchangeA.drain()
        assertEquals(b, vault.syncConnection().liveDestination())
        assertEquals(listOf(id), journalB.inFlight("ingest").toList())
        assertTrue(push(b).isEmpty())

        val fakeB = FakeRelay(configB, sealReply(uploadB.request.nonce, phone, hubB, receipt(1)), uploadB.request.nonce)
        val exchangeB = RelayExchange(protocolB, journalB, fakeB.mailbox, { delivery, body ->
            vault.applyUploadReceipt(b, delivery.ids, body)
        })
        exchangeB.drain()
        assertTrue(journalB.inFlight("ingest").isEmpty())
        assertEquals(listOf(summary.id), push(b))
    }

    private class Fixture(val context: Context) {
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        var vault = Vault(context, prefs)

        fun reopen() {
            vault.close()
            vault = Vault(context, prefs)
        }

        fun oldSchema(change: SQLiteDatabase.() -> Unit) {
            editDatabase {
                execSQL("ALTER TABLE records DROP COLUMN sync_replay")
                execSQL("ALTER TABLE records DROP COLUMN sync_hub")
                execSQL("DROP TABLE record_deliveries")
                execSQL("DROP TABLE summary_deliveries")
                change()
            }
        }

        fun editDatabase(change: SQLiteDatabase.() -> Unit) {
            vault.close()
            val key = Keys(context).databaseKey(true)
            try {
                SQLiteDatabase.openOrCreateDatabase(File(context.noBackupFilesDir, "history.db"), key, null, null).use { db ->
                    db.change()
                }
            } finally { key.fill(0) }
            vault = Vault(context, prefs)
        }

        fun pair(destination: SyncDestination, config: RelayConfig? = null) =
            vault.pairSyncConnection(connection(destination).put("relay", config?.json()))
        fun batch(destination: SyncDestination) = vault.uploadBatch(destination).map { it.first }
        fun transcript(label: String, private: Boolean = false) = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", "The museum is open: $label",
            sourceRef = "audio:$label", method = "asr", private = private)))
        fun note(body: String) = requireNotNull(vault.ingest(Draft(Sources.NOTE, "Fixture", body, method = "manual")))
        fun correct(parent: String, private: Boolean = false) = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "Phone correction",
            method = "manual", corrects = parent, private = private)))
        fun editLine(root: String, revision: String, text: String): String = vault.correctConversationLine(
            root, TranscriptLineCorrection(revision, 0, requireNotNull(vault.get(revision)).body), text,
        )
        fun remoteCorrection(parent: String) = JSONObject(vault.wire(parent)!!).apply {
            put("id", Ids.next()).put("corrects", parent).put("source", Sources.CORRECTION)
                .put("device", "mac-fixture").put("body", "Desktop-only correction")
            remove("source_ref")
        }

        fun push(destination: SyncDestination): List<String> = runBlocking {
            var sent = emptyList<String>()
            vault.pushOwnSummaries(destination) { operation, body ->
                assertEquals("conversations.put", operation)
                val summaries = body.getJSONArray("summaries")
                sent = List(summaries.length()) { summaries.getJSONObject(it).getString("id") }
                JSONObject().put("saved", JSONArray(sent)).put("stale", JSONArray())
            }
            sent
        }

        fun journal(): RelayJournal {
            val data = requireNotNull(vault.syncConnection())
            return RelayJournal(data, { vault.saveSyncConnection(data) })
        }
    }

    private class FakeRelay(config: RelayConfig, reply: ByteArray, nonce: String) {
        val mailbox = RelayMailbox(config, http = { method, url, _, _, _, _ ->
            when {
                method == "GET" && "?" in url -> DeviceHttpReply(200,
                    JSONObject().put("messages", JSONArray(listOf(JSONObject().put("id", nonce)))).toString().toByteArray())
                method == "GET" -> DeviceHttpReply(200, reply)
                method == "DELETE" -> DeviceHttpReply(200)
                else -> error("Unexpected mailbox request $method")
            }
        })
    }

    private fun isolated(test: Fixture.() -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "transcript-delivery-${UUID.randomUUID()}"
        val root = File(base.noBackupFilesDir, name)
        val prefNames = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = root.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(prefNames::add), mode)
        }
        val fixture = Fixture(context)
        try {
            fixture.test()
        } finally {
            fixture.vault.close()
            root.deleteRecursively()
            prefNames.forEach(base::deleteSharedPreferences)
        }
    }

    private companion object {
        fun connection(destination: SyncDestination) = JSONObject().put("hub", destination.hub).put("device", destination.device)
        fun summary(vararg ids: String) = ConversationSummary(Ids.next(), ids.toList(), 10, 20, "Museum", "The museum opens.", emptyList())
        fun macSummaries(record: String) = JSONArray(listOf(JSONObject().put("id", Ids.next())
            .put("record_ids", JSONArray(listOf(record))).put("start_ms", 10).put("end_ms", 20)
            .put("title", "Desktop summary").put("summary", "Fixture summary").put("points", JSONArray())))
        fun receipt(accepted: Int, vararg refused: Int) = JSONObject().put("accepted", accepted).put("duplicates", 0)
            .put("rejected", JSONArray(refused.map { JSONObject().put("index", it).put("errors", JSONArray(listOf("Fixture rejection"))) }))
        fun mailbox(seed: Int) = RelayConfig("https://relay.example.test", wireId(seed), wireId(seed + 1),
            wireId(seed + 2), "fixture_token_0123456789")
        fun wireId(seed: Int) = ByteArray(16) { seed.toByte() }.base64url()
        fun sealReply(nonce: String, phone: org.bouncycastle.crypto.AsymmetricCipherKeyPair,
            hub: org.bouncycastle.crypto.AsymmetricCipherKeyPair, body: JSONObject): ByteArray {
            val hpke = HPKE(HPKE.mode_auth, HPKE.kem_X25519_SHA256, HPKE.kdf_HKDF_SHA256, HPKE.aead_AES_GCM128)
            val publicKey = hpke.deserializePublicKey(DeviceEnvelope.public(phone))
            val payload = JSONObject().put("status", 200).put("body", body).toString().toByteArray()
            val (ct, enc) = hpke.seal(publicKey, DeviceEnvelope.RESPONSE_INFO.toByteArray(), nonce.toByteArray(), payload,
                null, null, hub)
            return JSONObject().put("v", 1).put("enc", enc.base64url()).put("ct", ct.base64url()).toString().toByteArray()
        }
    }
}
