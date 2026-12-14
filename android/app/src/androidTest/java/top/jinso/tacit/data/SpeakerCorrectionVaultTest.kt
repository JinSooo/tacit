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
import top.jinso.tacit.audio.EncryptedAudioStore
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.core.LINE_CORRECTION_CONFLICT
import top.jinso.tacit.core.LINE_CORRECTION_KEY
import top.jinso.tacit.core.SPEAKER_CORRECTION_KEY
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.applyUploadReceipt
import top.jinso.tacit.sync.uploadBatch
import java.io.File
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

/** Changing who said a line is a correction of display and attribution only. */
@RunWith(AndroidJUnit4::class)
class SpeakerCorrectionVaultTest {
    private val hub = SyncDestination("fixture-hub-a", "android-aebagbaf")
    private val body = "[10:10:01] 我：Fold the card.\n[10:10:04] 对方 1：Bring the blue paper."

    @Test fun aPhoneSpeakerChangeIsSavedUploadedUnderItsOwnKeyAndCanBeUndone() = isolated {
        vault.pairSyncConnection(JSONObject().put("hub", hub.hub).put("device", hub.device))
        val root = transcript()
        val change = vault.correctConversationSpeaker(root,
            TranscriptLineCorrection(root, 1, "Bring the blue paper.", "对方 1"), "我")
        assertEquals("[10:10:01] 我：Fold the card.\n[10:10:04] 我：Bring the blue paper.", vault.get(change)?.body)
        val edits = vault.previousConversationEdits(root, requireNotNull(vault.get(change)))
        assertEquals(mapOf(1 to "对方 1"), edits.speakers)
        assertEquals(emptyMap<Int, String>(), edits.texts)
        val extra = JSONObject(requireNotNull(vault.uploadableWire(change))).getJSONObject("context").getJSONObject("extra")
        assertTrue(extra.has(SPEAKER_CORRECTION_KEY))
        assertFalse(extra.has(LINE_CORRECTION_KEY))

        // A choice made on an older version conflicts instead of overwriting the newer one.
        assertThrows(TranscriptLineConflict::class.java) {
            vault.correctConversationSpeaker(root, TranscriptLineCorrection(root, 1, "Bring the blue paper.", "对方 1"), "对方 2")
        }
        val undo = vault.correctConversationSpeaker(root,
            TranscriptLineCorrection(change, 1, "Bring the blue paper.", "我"), "对方 1")
        assertEquals(body, vault.get(undo)?.body)
        assertEquals(emptyMap<Int, String>(), vault.previousConversationEdits(root, requireNotNull(vault.get(undo))).speakers)
    }

    @Test fun aComputerSpeakerChangeArrivesWithTheOriginalSpeaker() = isolated {
        vault.pairSyncConnection(JSONObject().put("hub", hub.hub).put("device", hub.device))
        val root = transcript()
        val remote = JSONObject(requireNotNull(vault.wire(root))).apply {
            put("id", Ids.next()).put("corrects", root).put("source", Sources.CORRECTION).put("device", "mac-fixture")
            put("t_start", "2099-01-01T00:00:00Z")
            put("body", "[10:10:01] 对方 2：Fold the card.\n[10:10:04] 对方 1：Bring the blue paper.")
            put("context", JSONObject().put("extra", JSONObject().put(SPEAKER_CORRECTION_KEY, JSONObject()
                .put("expected_revision_id", root).put("line_index", 0).put("original_text", "Fold the card.")
                .put("original_speaker", "我"))))
            remove("source_ref")
        }
        vault.applyChanges(hub, listOf(RecordChange.Correction(remote)))
        val current = requireNotNull(vault.latestCorrection(root))
        assertEquals(remote.getString("id"), current.id)
        assertEquals(mapOf(0 to "我"), vault.previousConversationEdits(root, current).speakers)
    }

    /** Review 2026-12-12: an edit saved on a speaker change before its 409 arrived stayed shown and never left. */
    @Test fun aRefusedSpeakerChangeTakesTheEditBuiltOnItAlongAndKeepsItsTextAsADraft() = isolated {
        vault.pairSyncConnection(JSONObject().put("hub", hub.hub).put("device", hub.device))
        val root = transcript()
        val first = vault.uploadBatch(hub).map { it.first }
        vault.applyUploadReceipt(hub, first, JSONObject().put("accepted", first.size).put("duplicates", 0).put("rejected", JSONArray()))
        val speaker = vault.correctConversationSpeaker(root,
            TranscriptLineCorrection(root, 1, "Bring the blue paper.", "对方 1"), "我")
        val sent = vault.uploadBatch(hub).map { it.first }
        assertEquals(listOf(speaker), sent)
        // Saved while the speaker change is still on its way.
        val text = vault.correctConversationLine(root, TranscriptLineCorrection(speaker, 1, "Bring the blue paper."), "Bring the red paper.")
        // The computer had already saved its own edit, older than the phone's text edit.
        val computer = JSONObject(requireNotNull(vault.wire(root))).apply {
            put("id", Ids.next()).put("corrects", root).put("source", Sources.CORRECTION).put("device", "mac-fixture")
            put("t_start", Instant.ofEpochMilli(requireNotNull(vault.get(speaker)).start).toString())
            put("body", "[10:10:01] 我：Fold the blue card.\n[10:10:04] 对方 1：Bring the blue paper.")
            remove("source_ref")
            remove("context")
        }
        val refusal = JSONObject().put("index", 0).put("status", 409).put("errors", JSONArray(listOf(LINE_CORRECTION_CONFLICT)))
            .put("conflict", JSONObject().put("current_revision_id", computer.getString("id")).put("current_text", JSONObject.NULL))
        vault.applyUploadReceipt(hub, sent, JSONObject().put("accepted", 0).put("duplicates", 0).put("rejected", JSONArray(listOf(refusal))))
        vault.applyChanges(hub, listOf(RecordChange.Correction(computer)))

        assertEquals(computer.getString("id"), vault.latestCorrection(root)?.id)
        assertTrue(vault.isCurrentConversationRevision(root, computer.getString("id")))
        assertEquals(computer.getString("body"), vault.localConversationRecords().single { it.first.id == root }.second?.body)
        assertEquals("Bring the red paper.", vault.conflictedConversationLines(root)[1]?.input)
        assertFalse(text in vault.uploadBatch(hub).map { it.first })
    }

    /** Review 2026-12-12 round 2 item 4: a draft of one line showed the refused edit's other line as the current text. */
    @Test fun aDraftOfAnotherLineBuiltOnARefusedChangeWaitsForTheComputersVersion() = isolated {
        vault.pairSyncConnection(JSONObject().put("hub", hub.hub).put("device", hub.device))
        val root = transcript()
        val first = vault.uploadBatch(hub).map { it.first }
        vault.applyUploadReceipt(hub, first, JSONObject().put("accepted", first.size).put("duplicates", 0).put("rejected", JSONArray()))
        val speaker = vault.correctConversationSpeaker(root, TranscriptLineCorrection(root, 0, "Fold the card.", "我"), "对方 2")
        val sent = vault.uploadBatch(hub).map { it.first }
        assertEquals(listOf(speaker), sent)
        vault.correctConversationLine(root, TranscriptLineCorrection(speaker, 1, "Bring the blue paper."), "Bring the red paper.")
        val computer = JSONObject(requireNotNull(vault.wire(root))).apply {
            put("id", Ids.next()).put("corrects", root).put("source", Sources.CORRECTION).put("device", "mac-fixture")
            put("t_start", Instant.ofEpochMilli(requireNotNull(vault.get(speaker)).start).toString())
            put("body", "[10:10:01] 我：Fold the blue card.\n[10:10:04] 对方 1：Bring the green paper.")
            remove("source_ref")
            remove("context")
        }
        // The refusal of the line-0 change carries the computer's line 0.
        val refusal = JSONObject().put("index", 0).put("status", 409).put("errors", JSONArray(listOf(LINE_CORRECTION_CONFLICT)))
            .put("conflict", JSONObject().put("current_revision_id", computer.getString("id")).put("current_text", "Fold the blue card."))
        vault.applyUploadReceipt(hub, sent, JSONObject().put("accepted", 0).put("duplicates", 0).put("rejected", JSONArray(listOf(refusal))))

        val waiting = requireNotNull(vault.conflictedConversationLines(root)[1])
        assertEquals("Bring the red paper.", waiting.input)
        assertEquals(computer.getString("id"), waiting.awaiting?.revisionId)
        assertNull(waiting.awaiting?.currentText)
        vault.applyChanges(hub, listOf(RecordChange.Correction(computer)))
        val arrived = requireNotNull(vault.conflictedConversationLines(root)[1])
        assertEquals("Bring the red paper.", arrived.input)
        assertNull(arrived.awaiting)
    }

    /** Final review 2026-12-12 item 2: the computer deleted its version before the phone pulled it. */
    @Test fun aDraftWaitingForAComputerVersionThatWasDeletedCanBeSavedAgain() = isolated {
        vault.pairSyncConnection(JSONObject().put("hub", hub.hub).put("device", hub.device))
        val root = transcript()
        val first = vault.uploadBatch(hub).map { it.first }
        vault.applyUploadReceipt(hub, first, JSONObject().put("accepted", first.size).put("duplicates", 0).put("rejected", JSONArray()))
        val speaker = vault.correctConversationSpeaker(root, TranscriptLineCorrection(root, 0, "Fold the card.", "我"), "对方 2")
        val sent = vault.uploadBatch(hub).map { it.first }
        vault.correctConversationLine(root, TranscriptLineCorrection(speaker, 1, "Bring the blue paper."), "Bring the red paper.")
        val computer = Ids.next()
        val refusal = JSONObject().put("index", 0).put("status", 409).put("errors", JSONArray(listOf(LINE_CORRECTION_CONFLICT)))
            .put("conflict", JSONObject().put("current_revision_id", computer).put("current_text", "Fold the blue card."))
        vault.applyUploadReceipt(hub, sent, JSONObject().put("accepted", 0).put("duplicates", 0).put("rejected", JSONArray(listOf(refusal))))
        assertEquals(computer, requireNotNull(vault.conflictedConversationLines(root)[1]).awaiting?.revisionId)

        vault.applyChanges(hub, listOf(RecordChange.Delete(computer, null, null)))
        val released = requireNotNull(vault.conflictedConversationLines(root)[1])
        assertEquals("Bring the red paper.", released.input)
        assertNull(released.awaiting)
    }

    /** Review 2026-12-12 item 8: the name of a speaker whose only line was changed vanished from "Restore". */
    @Test fun theOriginalSpeakerKeepsItsNameAfterTheirLastLineWasChanged() = isolated {
        val root = transcript()
        vault.setParticipantAlias(root, root, 1, null, "小海", emptySet())
        val change = vault.correctConversationSpeaker(root,
            TranscriptLineCorrection(root, 1, "Bring the blue paper.", "对方 1"), "我")
        val current = requireNotNull(vault.get(change))
        assertEquals(emptyMap<String, Any>(), vault.participantAliases(root, current.body))
        val names = vault.participantAliases(root, current.body, also = vault.changedSpeakerParticipants(root, current))
        assertEquals("小海", names["1"]?.name)
    }

    @Test fun voicesTheSelfSpeakerAndTranscriptionStateAreUntouched() = isolated {
        // Presence, "me" and whether to transcribe are decided from this store and the voiceprint alone.
        val store = EncryptedAudioStore(context)
        store.saveSpeakers(listOf(JSONObject().put("id", "voice-me").put("me", true).put("seconds", 42.0),
            JSONObject().put("id", "voice-other").put("seconds", 8.0)))
        store.saveClip(JSONObject().put("id", "clip-1").put("start", 1_700_000_000_000L).put("samples", 16_000).put("conversation", "scene-1").put("analyzed", true))
        // saveClip and saveSpeakers persist; a fresh store reads them back, like the check below.
        val before = snapshot(EncryptedAudioStore(context))
        val root = transcript()
        val change = vault.correctConversationSpeaker(root,
            TranscriptLineCorrection(root, 1, "Bring the blue paper.", "对方 1"), "我")
        vault.correctConversationSpeaker(root, TranscriptLineCorrection(change, 0, "Fold the card.", "我"), "对方 1")
        assertEquals(before, snapshot(EncryptedAudioStore(context)))
    }

    private fun Fixture.snapshot(store: EncryptedAudioStore): List<String> {
        val dir = File(context.noBackupFilesDir, "audio")
        // The index database is compared by what it reads back below; its pages and log change on every open.
        val files = dir.walkTopDown().filter(File::isFile).filterNot { it.name.startsWith("audio-index.db") }
            .sortedBy { it.path }.map { file ->
            file.relativeTo(dir).path + " " + MessageDigest.getInstance("SHA-256").digest(file.readBytes())
                .joinToString("") { "%02x".format(it) }
        }.toList()
        return files + store.speakers().map(JSONObject::toString).sorted() + store.clips().map(JSONObject::toString).sorted() +
            store.transcripts().map(JSONObject::toString).sorted()
    }

    private class Fixture(val context: Context) {
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        val vault = Vault(context, prefs)
    }

    private fun Fixture.transcript() = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", body,
        sourceRef = "audio:speaker-${UUID.randomUUID()}", method = "asr")))

    private fun isolated(test: Fixture.() -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "speaker-correction-${UUID.randomUUID()}"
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
}
