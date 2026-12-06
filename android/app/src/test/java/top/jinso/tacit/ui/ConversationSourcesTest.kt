package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationPointSource

class ConversationSourcesTest {
    private val first = "Open the blue door."
    private val second = "Put down the box."
    private val record = HistoryRecord("clip", "android.audio", "Practice",
        "我：$first\n我：$second", 1000, 2000, null, "normal", null, 0)
    private val transcript = ConversationTranscript(record, record)

    private fun source(line: Int, revision: String = record.id) = ConversationPointSource(record.id, revision, line)

    private fun available(
        vararg sources: ConversationPointSource,
        transcript: ConversationTranscript = this.transcript,
    ) = availablePointSources(listOf(sources.toList()), mapOf(record.id to transcript)).single()

    @Test fun findsOnlyTheCitedSecondSentenceInTheMergedTurn() {
        val source = source(1)
        assertEquals(listOf(source), available(source))
        val reading = readableConversationPart(transcript, "对方：$first\n对方：$second")
        val passage = reading.passages.getValue(source.lineIndex)
        assertEquals(0, passage.turnIndex)
        assertEquals(first.length + 1 until first.length + 1 + second.length, passage.range)
        assertEquals(second, reading.turns[passage.turnIndex].line.text.substring(passage.range))
    }

    @Test fun retainsBothSourcesInCitationOrderAndKeepsRepeatedSentencesSeparate() {
        val repeated = record.copy(body = "我：$first\n我：$first")
        val transcript = ConversationTranscript(repeated, repeated)
        val references = listOf(source(1), source(0))
        assertEquals(references, available(*references.toTypedArray(), transcript = transcript))
        val reading = readableConversationPart(transcript, repeated.body)
        assertEquals((first.length + 1) until (2 * first.length + 1), reading.passages.getValue(1).range)
        assertEquals(0 until first.length, reading.passages.getValue(0).range)
    }

    @Test fun keepsBlankLinesInTheOriginalNumbering() {
        val withBlank = record.copy(body = "我：$first\n\n我：$second")
        val transcript = ConversationTranscript(withBlank, withBlank)
        val references = available(source(1), source(2), transcript = transcript)
        assertEquals(listOf(source(2)), references)
        assertEquals("我：$second", transcript.lines[2])
        assertEquals(first.length + 1, readableConversationPart(transcript, withBlank.body).passages.getValue(2).range.first)
    }

    @Test fun ignoresSourcesWhoseRecordIsMissing() {
        assertEquals(listOf(emptyList<ConversationPointSource>()),
            availablePointSources(listOf(listOf(source(0))), emptyMap()))
    }

    @Test fun usesTheMatchingCorrectionAndFallsBackToItsExactRawLine() {
        val correction = record.copy(id = "revision", body = "Leave the box by the window.", corrects = record.id)
        val transcript = ConversationTranscript(record, correction)
        val source = source(0, correction.id)
        assertEquals(listOf(source), available(source, transcript = transcript))
        assertEquals(correction.body, transcript.lines[source.lineIndex])
        assertTrue(readableConversationPart(transcript, correction.body).passages.isEmpty())
    }

    @Test fun ignoresSourcesForSupersededRevisionsWhileKeepingValidOnes() {
        val correction = record.copy(id = "revision", corrects = record.id)
        val transcript = ConversationTranscript(record, correction)
        val current = source(1, correction.id)
        assertEquals(listOf(current), available(source(0), current, transcript = transcript))
    }

    @Test fun ignoresLineNumbersOutsideTheCurrentBody() {
        assertEquals(listOf(source(1)), available(source(-1), source(1), source(2)))
    }

    @Test fun fallsBackToTheRawLineIfCleanupOmittedIt() {
        val withFiller = record.copy(body = "我：嗯\n我：$second")
        val transcript = ConversationTranscript(withFiller, withFiller)
        assertEquals(listOf(source(0)), available(source(0), transcript = transcript))
        assertNull(readableConversationPart(transcript, withFiller.body).passages[0])
        assertEquals("我：嗯", transcript.lines[0])
    }

    @Test fun fallsBackToTheRawLineIfRenderedTextNoLongerMatches() {
        val reading = readableConversationPart(transcript, "我：$second\n我：$first")
        assertEquals(1, reading.turns.size)
        assertTrue(reading.passages.isEmpty())
    }

    @Test fun legacySummariesWithNullSourcesHaveNoClickablePoints() {
        assertTrue(availablePointSources(null, mapOf(record.id to transcript)).isEmpty())
    }

    @Test fun emptyPointSlotsDoNotShiftLaterCitations() {
        val references = listOf(emptyList(), listOf(source(1)))
        assertEquals(references, availablePointSources(references, mapOf(record.id to transcript)))
    }
}
