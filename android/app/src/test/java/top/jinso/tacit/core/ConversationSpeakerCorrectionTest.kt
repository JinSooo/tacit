package top.jinso.tacit.core

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File

/**
 * Shared speaker-correction cases. The fixture's permissions and scenes groups are enforced and assembled by the hub:
 * the phone limits itself to its own recordings through the same local check as sentence edits.
 */
class ConversationSpeakerCorrectionTest {
    private val fixture = JSONObject(File("../../schema/fixtures/conversation-speaker-correction.json").readText())
    private fun JSONObject.objects(key: String) = getJSONArray(key).let { list -> (0 until list.length()).map(list::getJSONObject) }
    private fun JSONObject.text(key: String) = if (isNull(key)) null else getString(key)

    @Test fun sharedSpeakerEdits() {
        for (sample in fixture.objects("edits")) {
            val name = sample.getString("name")
            val revision = sample.getString("revision_id")
            val edit = TranscriptLineCorrection(sample.getString("expected_revision_id"), sample.getInt("line_index"),
                sample.getString("original_text"), sample.getString("original_speaker"))
            val result = runCatching { replaceTranscriptSpeaker(revision, sample.getString("body"), edit, sample.getString("new_speaker")) }
            when (sample.getInt("status")) {
                200 -> assertEquals(name, sample.getString("result"), result.getOrThrow())
                400 -> assertTrue(name, result.exceptionOrNull() is IllegalArgumentException)
                409 -> {
                    val conflict = result.exceptionOrNull() as? TranscriptLineConflict ?: error(name)
                    assertEquals(name, revision, conflict.revisionId)
                    assertEquals(name, sample.text("current_text"), conflict.currentText)
                }
                else -> error(name)
            }
        }
    }

    @Test fun sharedSpeakerCandidates() {
        fun choice(value: JSONObject) = SpeakerChoice(value.getString("speaker"), value.text("name"))
        for (sample in fixture.objects("candidates")) {
            val aliases = sample.getJSONObject("aliases").let { names -> names.keys().asSequence().associateWith(names::getString) }
            val (candidates, restore) = speakerChoices(sample.getString("body"), sample.getInt("line_index"), aliases,
                sample.text("original_speaker"))
            val name = sample.getString("name")
            assertEquals(name, sample.objects("candidates").map(::choice), candidates)
            assertEquals(name, sample.optJSONObject("restore")?.let(::choice), restore)
        }
    }

    /** Review 2026-12-12 item 9: two people with the same name could not be told apart in the picker. */
    @Test fun sharedSpeakerTitles() {
        for (sample in fixture.objects("titles")) {
            val choices = sample.objects("choices").map { SpeakerChoice(it.getString("speaker"), it.text("name")) }
            val titles = sample.getJSONArray("titles").let { list -> (0 until list.length()).map(list::getString) }
            assertEquals(sample.getString("name"), titles, speakerChoiceTitles(choices) { it })
        }
    }

    /** Review 2026-12-12 item 4: each shown line rescanned the whole transcript for its candidates. */
    @Test fun aLongTranscriptIsScannedForSpeakersOnce() {
        val body = (0 until 2_000).joinToString("\n") { "[10:%02d:%02d] %s：第 %d 句".format(it / 60 % 60, it % 60,
            if (it % 3 == 0) "我" else "对方 ${it % 3}", it) }
        val labels = transcriptSpeakerLabels(body)
        assertEquals(setOf("我", "对方 1", "对方 2"), labels)
        val lines = body.split('\n')
        val started = System.nanoTime()
        val all = lines.map { speakerChoices(labels, it, emptyMap(), null) }
        assertTrue(System.nanoTime() - started < 2_000_000_000L)
        assertEquals(listOf("我", "对方 2"), all[1].first.map { it.speaker })
        assertEquals(speakerChoices(body, 1, emptyMap(), null), all[1])
    }

    @Test fun sharedHistoryWalksTextAndSpeakerEditsTogether() {
        for (sample in fixture.objects("history")) {
            val root = sample.getString("root")
            val versions = sample.objects("versions").map { version ->
                val edit = if (!version.has("kind")) null else TranscriptLineCorrection(version.getString("expected_revision_id"),
                    version.getInt("line_index"), version.getString("original_text"), version.text("original_speaker").takeIf {
                        version.getString("kind") == "speaker"
                    })
                TranscriptVersion(version.getString("id"), version.getString("body"), edit, if (edit == null) null else root)
            }.associateBy { it.id }
            val current = versions.values.last()
            val previous = previousTranscriptEdits(root, current, versions::get)
            val name = sample.getString("name")
            val texts = sample.objects("line_corrections").associate { it.getInt("line_index") to it.getString("original_text") }
            val speakers = sample.objects("speaker_corrections").associate { it.getInt("line_index") to it.getString("original_speaker") }
            assertEquals(name, texts, previous.texts)
            assertEquals(name, speakers, previous.speakers)
        }
    }

    @Test fun speakerEditsTravelUnderTheirOwnKeyAndNeverWithASentenceEdit() {
        val edit = TranscriptLineCorrection("01KBZ6NS2G0000000000000001", 1, "已经放在抽屉", "对方 1")
        val record = JSONObject().put("context", JSONObject().put("extra", JSONObject().put(edit.key, edit.wire())))
        assertEquals(SPEAKER_CORRECTION_KEY, edit.key)
        assertEquals(edit, TranscriptLineCorrection.read(record))
        val text = edit.copy(originalSpeaker = null)
        record.getJSONObject("context").getJSONObject("extra").put(LINE_CORRECTION_KEY, text.wire())
        assertNull(TranscriptLineCorrection.read(record))
        val odd = JSONObject().put("context", JSONObject().put("extra", JSONObject()
            .put(SPEAKER_CORRECTION_KEY, edit.copy(originalSpeaker = "小海").wire())))
        assertNull(TranscriptLineCorrection.read(odd))
    }
}
