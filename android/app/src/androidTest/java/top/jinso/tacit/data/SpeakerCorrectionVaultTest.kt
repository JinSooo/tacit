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
import top.jinso.tacit.audio.PreparedVoice
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.audio.VoicePart
import top.jinso.tacit.audio.VoiceSource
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

    @Test fun familiarVoiceRequiresExplicitConsentAndDoesNotReplaceTheNameOrTheOriginal() = isolated {
        val clip = UUID.randomUUID().toString()
        val root = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", body, method = "asr", sourceRef = "audio:$clip")))
        val source = VoiceSource(root, "1", 1, listOf(VoicePart(TranscriptAudio(root, clip, 1, 0, 96_000), 96_000)))
        val teaching = PreparedVoice(source, FloatArray(512) { 1f })
        vault.setParticipantAlias(root, root, 1, null, "小满", emptySet())
        val original = vault.participantAliases(root, body).getValue("1")
        assertTrue(vault.savedVoices(true).isEmpty())
        vault.setParticipantAlias(root, root, 1, original.revision, "小满", emptySet(), teaching)
        vault.close()
        vault = Vault(context, prefs)
        val row = vault.savedVoices(true).single()
        assertEquals("小满", row.name)
        assertEquals(512, row.vector.size)
        assertTrue(vault.savedVoices().single().vector.isEmpty())
        assertEquals(original, vault.participantAliases(root, body)["1"])
        assertEquals(body, vault.get(root)?.body)
        assertTrue(runCatching { vault.setParticipantAlias(root, root, 1, original.revision, "新名", emptySet(), teaching) }.isFailure)
        assertEquals(original, vault.participantAliases(root, body)["1"])
        vault.editVoice(row.id, row.name, null)
        vault.editVoice(row.id, row.name, null)
        assertTrue(vault.savedVoices().isEmpty())
        assertEquals("小满", vault.participantAliases(root, body)["1"]?.name)
        vault.setParticipantAlias(root, root, 1, original.revision, "小满", emptySet(), teaching)
        assertEquals(1, vault.savedVoices().size)
        assertTrue(vault.delete(root) > 0)
        vault.close()
        vault = Vault(context, prefs)
        assertTrue(vault.savedVoices(true).isEmpty())
        assertTrue(runCatching { vault.setParticipantAlias(root, root, 1, original.revision, "重试", emptySet(), teaching) }.isFailure)
    }

    @Test fun anotherFileInTheSameSceneCannotRecommendItselfAndPrivateHistoryStaysOut() = isolated {
        val scene = UUID.randomUUID().toString()
        fun recording(clip: String, sceneID: String, private: Boolean = false) = checkNotNull(vault.ingest(
            Draft(Sources.AUDIO, "Fixture", body, method = "asr", private = private, sourceRef = "audio:$clip",
                conversationScene = sceneID)))
        val clip = UUID.randomUUID().toString()
        val root = recording(clip, scene)
        val same = recording(UUID.randomUUID().toString(), scene)
        val other = recording(UUID.randomUUID().toString(), UUID.randomUUID().toString())
        val source = VoiceSource(root, "1", 1, listOf(VoicePart(TranscriptAudio(root, clip, 1, 0, 96_000), 96_000)))
        vault.setParticipantAlias(root, root, 1, null, "小满", emptySet(), PreparedVoice(source, FloatArray(512) { 1f }))
        assertTrue(vault.savedVoices(true, same).isEmpty())
        val entry = vault.savedVoices(true, other).single()
        assertEquals(root, entry.root)
        recording(UUID.randomUUID().toString(), scene, private = true)
        assertTrue(vault.savedVoices(true, other).isEmpty())
        assertEquals(entry.id, vault.savedVoices().single().id)
        assertTrue(vault.savedVoices(picking = true).isEmpty())
        vault.editVoice(entry.id, entry.name, null)
        assertTrue(vault.savedVoices().isEmpty())
    }

    @Test fun directoryRenameAffectsOneVoiceAndCannotOverwriteOrResurrectIt() = isolated {
        fun teach(): String {
            val clip = UUID.randomUUID().toString()
            val root = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", body, method = "asr", sourceRef = "audio:$clip")))
            val source = VoiceSource(root, "1", 1, listOf(VoicePart(TranscriptAudio(root, clip, 1, 0, 96_000), 96_000)))
            vault.setParticipantAlias(root, root, 1, null, "小满", emptySet(), PreparedVoice(source, FloatArray(512) { 1f }))
            return root
        }
        val first = teach()
        val second = teach()
        val row = vault.savedVoices(true).single { it.root == first }
        val alias = vault.participantAliases(first, body).getValue("1")
        for (input in listOf("", "我", "对方 3", " 名字 ")) {
            assertTrue(runCatching { vault.editVoice(row.id, row.name, input) }.isFailure)
        }
        vault.editVoice(row.id, row.name, "夏至")
        vault.close()
        vault = Vault(context, prefs)
        assertTrue(runCatching { vault.editVoice(row.id, row.name, null) }.isFailure)
        assertTrue(runCatching { vault.editVoice(row.id, row.name, "冬青") }.isFailure)
        assertEquals(alias, vault.participantAliases(first, body).getValue("1"))
        val names = vault.savedVoices(true, picking = true)
        assertEquals("小满", names.single { it.root == second }.name)
        assertEquals("夏至", names.single { it.id == row.id }.name)
        assertTrue(row.vector.contentEquals(names.single { it.id == row.id }.vector))
        assertTrue(vault.delete(first) > 0)
        assertTrue(runCatching { vault.editVoice(row.id, "夏至", "麦冬") }.isFailure)
        assertEquals(second, vault.savedVoices().single().root)
    }

    @Test fun privateMismatchedAndCorrectedSourcesCannotLeaveAVoiceOrChangeName() = isolated {
        for (mode in listOf("private", "other", "corrected", "invalid")) {
            val clip = UUID.randomUUID().toString()
            val root = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture $mode", body, method = "asr",
                private = mode == "private", sourceRef = "audio:$clip")))
            val origin = if (mode == "other") "another" else clip
            val source = VoiceSource(root, "1", 1, listOf(VoicePart(TranscriptAudio(root, origin, 1, 0, 96_000), 96_000)))
            if (mode == "corrected") vault.correctConversationSpeaker(root,
                TranscriptLineCorrection(root, 1, "Bring the blue paper.", "对方 1"), "我")
            val teaching = PreparedVoice(source, FloatArray(512) { if (mode == "invalid") 0f else 1f })
            assertTrue(mode, runCatching { vault.setParticipantAlias(root, root, 1, null, "小满", emptySet(), teaching) }.isFailure)
            assertTrue(vault.savedVoices(true).isEmpty())
            assertTrue(vault.participantAliases(root, body).isEmpty())
        }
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
        var vault = Vault(context, prefs)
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
