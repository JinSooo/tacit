package top.jinso.tacit.ui

import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptTurn
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.data.ConversationPointSource

internal data class ConversationTranscript(val record: HistoryRecord, val revision: HistoryRecord) {
    val lines = revision.body.split('\n')
    val corrected get() = record.id != revision.id
    val sensitive get() = record.sensitivity == "private" || revision.sensitivity == "private"
}

internal fun availablePointSources(
    pointSources: List<List<ConversationPointSource>>?,
    transcripts: Map<String, ConversationTranscript>,
): List<List<ConversationPointSource>> = pointSources.orEmpty().map { sources ->
    sources.filter { source ->
        val transcript = transcripts[source.recordId] ?: return@filter false
        transcript.revision.id == source.revisionId && transcript.lines.getOrNull(source.lineIndex)?.isNotBlank() == true
    }
}

internal data class ReadablePassage(val turnIndex: Int, val range: IntRange)

internal data class ReadableConversationPart(
    val turns: List<TranscriptTurn>,
    val passages: Map<Int, ReadablePassage>,
)

internal fun readableConversationPart(
    transcript: ConversationTranscript,
    renderedBody: String,
): ReadableConversationPart {
    if (transcript.corrected) return ReadableConversationPart(emptyList(), emptyMap())
    val turns = readableTranscriptTurns(renderedBody)
    // The ledger can refresh names. Only reuse its indices when the spoken text still lines up.
    val rendered = renderedBody.lines().map(::transcriptLine)
    if (rendered.map { it.text } != transcript.lines.map { transcriptLine(it).text }) {
        return ReadableConversationPart(turns, emptyMap())
    }
    val passages = buildMap {
        turns.forEachIndexed { turnIndex, turn ->
            var afterPrevious = 0
            // Follow the original order, including repeated sentences within one merged turn.
            for (lineIndex in turn.sourceLines) {
                val text = rendered[lineIndex].text
                val start = turn.line.text.indexOf(text, afterPrevious)
                if (start < 0) break
                afterPrevious = start + text.length
                put(lineIndex, ReadablePassage(turnIndex, start until afterPrevious))
            }
        }
    }
    return ReadableConversationPart(turns, passages)
}
