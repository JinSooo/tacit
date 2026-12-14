package top.jinso.tacit.data

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.ParticipantAlias
import top.jinso.tacit.core.LINE_CORRECTION_CONFLICT
import top.jinso.tacit.core.RejectedConversationLine
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.iso
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.applyUploadReceipt
import top.jinso.tacit.sync.uploadBatch
import top.jinso.tacit.ui.hasAskVersions
import java.io.File
import java.time.Instant
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class LocalActivityVaultTest {
    @Test fun participantNamesSurviveReopenAndFollowOnlyProvenRoots() = isolated {
        val scene = "00000000-0000-4000-8000-000000000001"
        val line = "[10:00:00] 对方 1：纸鸢档案今天核对。"
        fun save(clip: String, scope: String?) = requireNotNull(vault.ingest(
            draft(clip).copy(body = line, conversationScene = scope),
        ))
        val anchor = save("paper-kite-first", scene)
        val sibling = save("paper-kite-next", scene)
        val other = save("windmill", "00000000-0000-4000-8000-000000000002")
        val summary = ConversationSummary(anchor, listOf(anchor, sibling), 10, 20, "纸鸢档案", "初稿", emptyList())
        val revisions = requireNotNull(vault.summaryInputRevisions(summary.recordIds))
        assertTrue(vault.saveOwnSummary(summary, revisions))
        vault.setParticipantAlias(anchor, anchor, 0, null, "乔小弦", emptySet())
        assertTrue(vault.ownSummaries().isEmpty())
        assertFalse(vault.saveOwnSummary(summary, revisions))
        reopen()
        assertEquals(line, vault.get(anchor)?.body)
        val local = requireNotNull(vault.participantAliases(sibling, line)["1"])
        assertEquals("乔小弦", local.name)
        val citation = AskEvidence(1, sibling, sibling, Sources.AUDIO, Instant.EPOCH, "", "",
            participantRevision = local.revision)
        assertTrue(vault.hasAskVersions(listOf(citation)))
        assertTrue(vault.participantAliases(other, line).isEmpty())
        pair()
        confirmUploads()
        val pending = vault.pendingParticipantAliases(destination, 20).single()
        assertEquals(local, pending.alias)
        vault.confirmParticipantAlias(destination, pending, JSONObject().put("alias_revision", local.revision))
        val remote = ParticipantAlias("1", "杭纸舟", Ids.next())
        vault.applyChanges(destination, listOf(RecordChange.ParticipantName(AliasChange(sibling, 0, remote))))
        assertEquals(remote, vault.participantAliases(anchor, line)["1"])
        assertFalse(vault.hasAskVersions(listOf(citation)))
        val renamed = citation.copy(participantRevision = remote.revision)
        assertTrue(vault.hasAskVersions(listOf(renamed)))
        vault.delete(anchor)
        assertEquals(remote, vault.participantAliases(sibling, line)["1"])
        vault.setParticipantAlias(sibling, sibling, 0, remote.revision, "", emptySet())
        assertNull(vault.participantAliases(sibling, line)["1"]?.name)
        assertFalse(vault.hasAskVersions(listOf(renamed)))
        vault.delete(sibling)
        assertTrue(vault.participantAliases(sibling, line).isEmpty())
    }

    @Test fun sentenceEditsWorkOfflineAndKeepAConflictingDraftWhenTheMacHasAlreadyWritten() = isolated {
        val root = record("kite-sentence")
        val original = "We are testing a kite."
        val corrected = "We are testing a paper glider."
        val summary = ConversationSummary("paper-kite", listOf(root), 10, 20, "Test kite", "First draft", emptyList())
        assertTrue(vault.saveOwnSummary(summary, requireNotNull(vault.summaryInputRevisions(listOf(root)))))
        val edit = TranscriptLineCorrection(root, 0, original)
        val local = vault.correctConversationLine(root, edit, corrected)
        assertEquals(mapOf(0 to original), vault.previousConversationLines(root, requireNotNull(vault.latestCorrection(root))))
        assertTrue(vault.summaries().isEmpty())
        assertEquals(local, assertThrows(TranscriptLineConflict::class.java) {
            vault.correctConversationLine(root, edit, "We are testing a model plane.")
        }.revisionId)
        reopen()
        assertEquals(corrected, vault.latestCorrection(root)?.body)
        pair()
        val batch = vault.uploadBatch(destination)
        assertEquals(listOf(root, local), batch.map { it.first })
        assertEquals(edit, TranscriptLineCorrection.read(batch.last().second))
        val fromMac = JSONObject(requireNotNull(vault.wire(root))).apply {
            put("id", Ids.next()).put("source", Sources.CORRECTION).put("corrects", root)
            put("device", "mac-fixture").put("body", "We are testing a paper kite.")
            put("t_start", iso(System.currentTimeMillis() + 1000))
            remove("t_end")
            remove("source_ref")
        }
        val conflict = JSONObject().put("current_revision_id", fromMac.getString("id")).put("current_text", fromMac.getString("body"))
        val rejection = JSONObject().put("index", 1).put("status", 409)
            .put("errors", JSONArray(listOf(LINE_CORRECTION_CONFLICT))).put("conflict", conflict)
        vault.applyUploadReceipt(destination, batch.map { it.first }, JSONObject().put("accepted", 1)
            .put("duplicates", 0).put("rejected", JSONArray(listOf(rejection))))
        assertEquals(fromMac.getString("body"), vault.conflictedConversationLines(root)[0]?.awaiting?.currentText)
        // The conversation page offers the newer text; the connection page does not report it as a failed upload.
        assertEquals(emptyMap<String, Int>(), vault.rejectedReasons(includeReasons = true))
        assertEquals(emptyMap<String, Int>(), vault.rejectedReasons(includeReasons = false))
        reopen()
        assertEquals(fromMac.getString("id"), vault.conflictedConversationLines(root)[0]?.awaiting?.revisionId)
        vault.applyChanges(destination, listOf(RecordChange.Correction(fromMac)))
        reopen()
        val current = requireNotNull(vault.latestCorrection(root))
        assertEquals(fromMac.getString("id"), current.id)
        assertEquals(mapOf(0 to RejectedConversationLine(corrected, null)), vault.conflictedConversationLines(root))
        val resolved = vault.correctConversationLine(root, TranscriptLineCorrection(current.id, 0, current.body), corrected)
        assertEquals(root, vault.get(resolved)?.corrects)
        assertEquals(corrected, vault.latestCorrection(root)?.body)
        assertTrue(vault.conflictedConversationLines(root).isEmpty())
        assertEquals(setOf(root, local, current.id, resolved), vault.deleteLocalActivityRecords(setOf(root)))
    }

    @Test fun aPhoneDescriptionSurvivesReopenAndResummarizingAndIsRemovedWhenItsRootIsDeleted() = isolated {
        val a = record("paper")
        val b = record("ink")
        val original = vault.get(a)
        val description = "Fold the sample paper into a kite."
        vault.saveLocalActivityDescription(setOf(b, a), description)
        reopen()
        assertEquals(listOf(LocalActivityDescription(setOf(a, b), description)), vault.localActivityDescriptions())
        assertFalse(File(context.noBackupFilesDir, "history.db").readBytes().toString(Charsets.ISO_8859_1).contains(description))
        val summary = ConversationSummary("paper-kite", listOf(a, b), 10, 20, "Test kite", "First draft", emptyList())
        val revision = requireNotNull(vault.summaryInputRevisions(summary.recordIds))
        assertTrue(vault.saveOwnSummary(summary, revision))
        assertTrue(vault.saveOwnSummary(summary.copy(summary = "Updated by the model"), revision))
        assertEquals("Updated by the model", vault.summaries().single().uploadJson().getString("summary"))
        assertEquals(description, vault.localActivityDescriptions().single().text)
        assertEquals(original, vault.get(a))

        vault.delete(b)
        assertTrue(vault.localActivityDescriptions().isEmpty())
        assertNotNull(vault.get(a))
    }

    @Test fun becomingPrivateClearsTheDescriptionForBothLocalAndReceivedCorrections() = isolated {
        val a = record("paper")
        val b = record("ink")
        vault.saveLocalActivityDescription(setOf(a), "First activity")
        vault.saveLocalActivityDescription(setOf(b), "Second activity")
        requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "Fold white paper.",
            method = "manual", corrects = a, private = true)))
        assertEquals(setOf(b), vault.localActivityDescriptions().single().roots)

        pair()
        val remote = JSONObject(requireNotNull(vault.wire(b))).apply {
            put("id", Ids.next()).put("source", Sources.CORRECTION).put("corrects", b)
            put("device", "mac-fixture").put("sensitivity", "private")
            remove("source_ref")
        }
        vault.applyChanges(destination, listOf(RecordChange.Correction(remote)))
        assertTrue(vault.localActivityDescriptions().isEmpty())
    }

    @Test fun deletingABatchRollsBackOnFailureThenRetriesWithDurableExactErasureAndSync() = isolated {
        pair()
        val (a, b, sibling) = listOf("paper", "ink", "string").map(::record)
        confirmUploads()
        val correction = requireNotNull(vault.ingest(Draft(Sources.CORRECTION, "Fixture", "Use white paper.",
            method = "manual", corrects = a)))
        confirmUploads()
        vault.saveLocalActivityDescription(setOf(a, b), "Test the kite.")
        failingId = b
        assertThrows(IllegalStateException::class.java) { vault.deleteLocalActivityRecords(linkedSetOf(a, b)) }
        assertEquals(setOf(a, b, sibling), vault.localConversationRecords().map { it.first.id }.toSet())
        assertNotNull(vault.get(correction))
        assertFalse(vault.isRecordDeleted(a))
        assertTrue(vault.pendingActivityAudio().isEmpty())
        assertTrue(vault.pendingDeletes(destination).isEmpty())
        assertEquals("Test the kite.", vault.localActivityDescriptions().single().text)

        failingId = null
        assertEquals(setOf(a, b, correction), vault.deleteLocalActivityRecords(linkedSetOf(a, b)))
        reopen()
        assertTrue(vault.isRecordDeleted(a))
        assertTrue(vault.isRecordDeleted(b))
        assertNull(vault.get(correction))
        assertNotNull(vault.get(sibling))
        assertNull(vault.ingest(draft("paper")))
        assertTrue(vault.localActivityDescriptions().isEmpty())
        assertEquals(setOf(a, b, correction), vault.pendingDeletes(destination).toSet())
        assertEquals(mapOf(a to vault.audioSourceRef("paper"), b to vault.audioSourceRef("ink")),
            vault.pendingActivityAudio().associate { it.id to it.sourceRef })
        vault.finishActivityAudioDeletion(setOf(a, b))
        assertTrue(vault.pendingActivityAudio().isEmpty())
    }

    // Regression: a plain JOIN let SQLite walk every recording per call; a long conversation then took ~9 s to open.
    @Test fun checkingWhetherALineCanBeEditedLooksUpOnlyTheGivenRecords() = isolated {
        val roots = (1..40).map { record("kite-$it") }
        assertTrue(vault.canCorrectConversationLine(roots.first()))
        val plan = vault.localActivityRecordsPlan()
        assertTrue(plan.toString(), plan.first().contains("members"))
        assertTrue(plan.toString(), plan.none { it.startsWith("SCAN r") || it.contains("(source=?)") })
    }

    private class Fixture(val context: Context) {
        val destination = SyncDestination("fixture-hub", "android-fixture")
        private val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        var failingId: String? = null
        var vault = open()
        private fun open() = Vault(context, prefs, onTranscriptInvalidated = { check(it != failingId) })
        fun reopen() { vault.close(); vault = open() }
        fun pair() = vault.pairSyncConnection(JSONObject().put("hub", destination.hub).put("device", destination.device))
        fun confirmUploads() {
            val batch = vault.uploadBatch(destination).map { it.first }
            vault.applyUploadReceipt(destination, batch, JSONObject().put("accepted", batch.size)
                .put("duplicates", 0).put("rejected", JSONArray()))
        }
        fun draft(clip: String) = Draft(Sources.AUDIO, "Fixture", "We are testing a kite.",
            sourceRef = "audio:$clip", method = "asr")
        fun record(clip: String) = requireNotNull(vault.ingest(draft(clip)))
    }

    private fun isolated(test: Fixture.() -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "local-activity-${UUID.randomUUID()}"
        val dir = File(base.noBackupFilesDir, name)
        val keys = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(keys::add), mode)
        }
        val fixture = Fixture(context)
        try {
            fixture.test()
        } finally {
            fixture.vault.close()
            dir.deleteRecursively()
            keys.forEach(base::deleteSharedPreferences)
        }
    }
}
