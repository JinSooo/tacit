package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import top.jinso.tacit.audio.RetainedUtterance
import top.jinso.tacit.audio.TranscriptAudio
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.audio.TranscriptParticipant
import top.jinso.tacit.core.HistoryRecord

/**
 * Review 2026-12-12 item 6: changing any speaker in a phone chunk dropped every line of that chunk out of its scene
 * identity and time, so the same person's talk across two chunks no longer read as one paragraph.
 */
class SpeakerChangeReadingTest {
    private val scene = "scene-fixture"
    private fun audio(record: String, utterance: Int) =
        RetainedUtterance(TranscriptAudio(record, "clip-$record", utterance, 0, 16_000), null)

    @Test fun aChangedSpeakerJoinsThatPersonsTalkAcrossChunksAndUnchangedLinesStillPlay() {
        val first = HistoryRecord("chunk-1", "android.audio", "Fixture", "对方 1：先把橙色纸鸢挂起来", 10_000, 12_000, null, "normal", null, 0)
        val second = HistoryRecord("chunk-2", "android.audio", "Fixture", "我：再挂左边那只蓝色的\n对方 1：右边那只也挂上去",
            12_100, 16_000, null, "normal", null, 0)
        val changed = second.copy(id = "chunk-2-v2", body = "对方 1：再挂左边那只蓝色的\n对方 1：右边那只也挂上去", corrects = second.id)
        val details = mapOf(
            first.id to TranscriptDetail(first.body, participants = mapOf(0 to TranscriptParticipant(scene, 1)),
                spokenAt = mapOf(0 to 10_000L)),
            second.id to TranscriptDetail(second.body, audio = mapOf(0 to audio(second.id, 0), 1 to audio(second.id, 1)),
                participants = mapOf(1 to TranscriptParticipant(scene, 1)), spokenAt = mapOf(0 to 12_100L, 1 to 14_000L)),
        )
        val paragraphs = readableConversation(listOf(ConversationTranscript(first, first), ConversationTranscript(second, changed)), details)
        assertEquals(listOf("对方 1"), paragraphs.map { it.line.speaker })
        assertEquals(3, paragraphs.single().sentences.size)
        // Same words at the same clock still play the recorded sentence.
        assertNotNull(paragraphs.single().sentences[1].audio)
        assertNotNull(paragraphs.single().sentences[2].audio)

        val reworded = changed.copy(id = "chunk-2-v3", body = "对方 1：再挂左边那只红色的\n对方 1：右边那只也挂上去")
        val edited = readableConversation(listOf(ConversationTranscript(second, reworded)), details).single()
        assertNull(edited.sentences[0].audio)
        assertNotNull(edited.sentences[1].audio)
    }

    /** Review 2026-12-12 round 2 item 5: after swapping both speakers of one chunk, no line kept the chunk's scene. */
    @Test fun swappingBothSpeakersOfAChunkStillJoinsThatPersonsTalkAcrossChunks() {
        val first = HistoryRecord("chunk-1", "android.audio", "Fixture", "对方 1：先把橙色纸鸢挂起来", 10_000, 12_000, null, "normal", null, 0)
        val second = HistoryRecord("chunk-2", "android.audio", "Fixture", "我：再挂左边那只蓝色的\n对方 1：右边那只也挂上去",
            12_100, 16_000, null, "normal", null, 0)
        val details = mapOf(
            first.id to TranscriptDetail(first.body, participants = mapOf(0 to TranscriptParticipant(scene, 1)),
                spokenAt = mapOf(0 to 10_000L)),
            second.id to TranscriptDetail(second.body, participants = mapOf(1 to TranscriptParticipant(scene, 1)),
                spokenAt = mapOf(0 to 12_100L, 1 to 14_000L)),
        )
        val once = second.copy(id = "chunk-2-v2", body = "对方 1：再挂左边那只蓝色的\n对方 1：右边那只也挂上去", corrects = second.id)
        val twice = second.copy(id = "chunk-2-v3", body = "对方 1：再挂左边那只蓝色的\n我：右边那只也挂上去", corrects = second.id)
        for ((version, speakers) in listOf(once to listOf("对方 1"), twice to listOf("对方 1", "我"))) {
            val paragraphs = readableConversation(listOf(ConversationTranscript(first, first), ConversationTranscript(second, version)), details)
            assertEquals(version.id, speakers, paragraphs.map { it.line.speaker })
        }
    }
}
