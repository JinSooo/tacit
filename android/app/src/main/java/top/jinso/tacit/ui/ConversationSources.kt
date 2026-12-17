package top.jinso.tacit.ui

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import top.jinso.tacit.audio.RetainedUtterance
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.audio.TranscriptParticipant
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.ParticipantAlias
import top.jinso.tacit.core.displayParticipantLine
import top.jinso.tacit.core.numberedParticipant as participantNumber
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.isReadableSpeech
import top.jinso.tacit.core.transcriptClockPrefix
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.core.transcriptSeparator
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.summary.NameSpelling
import top.jinso.tacit.summary.ReadingSpelling
import top.jinso.tacit.summary.spellReadableLine

internal data class ConversationTranscript(val record: HistoryRecord, val revision: HistoryRecord,
    val aliases: Map<String, ParticipantAlias> = emptyMap()) {
    val lines = revision.body.split('\n')
    val corrected get() = record.id != revision.id
    val sensitive get() = record.sensitivity == "private" || revision.sensitivity == "private"

    fun source(index: Int) = ConversationPointSource(record.id, revision.id, index)
    fun alias(index: Int) = lines.getOrNull(index)?.let(::participantNumber)?.let(aliases::get)
    fun displayLine(index: Int) = alias(index)?.name?.let { displayParticipantLine(lines[index], it) } ?: lines[index]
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

internal data class ConversationSentence(
    val line: TranscriptLine,
    val source: ConversationPointSource?,
    val audio: RetainedUtterance?,
    val range: IntRange,
    val spokenAt: Long?,
    /** The clock as written in the transcript, for a line whose exact time is unknown. */
    val clock: String? = null,
)

internal data class ConversationParagraph(val line: TranscriptLine, val sentences: List<ConversationSentence>, val named: Boolean = false)

// Keep a repeated start once (groups 1 and 2), or omit an isolated pause before longer speech.
private val falseStart = Regex("""(理论上就是|实际上就是|也就是说|我们|你们|他们|这个|那个|然后|就是|所以|其实|因为|如果|比如)\1+(?=[\p{IsHan}A-Za-z0-9])|([我你他她])(?:\2{2,}(?=[\p{IsHan}A-Za-z0-9])|\2(?=觉得|认为|打算|刚才|已经|需要|准备|先|想|要|把|们))|(?:^|(?<=[。！？；]))(?:呃+[，,、 ]*|嗯+[，, ]+(?![不没未无]))(?=[\p{IsHan}A-Za-z0-9]{4})|(?<=[\p{IsHan}])呃+(?!逆)(?=[\p{IsHan}]{4})""")

internal fun ConversationParagraph.readingText(text: AnnotatedString, marks: List<ReadingSpelling> = emptyList()): AnnotatedString {
    val removals = mutableListOf<IntRange>()
    for (sentence in sentences) {
        val source = sentence.source ?: continue
        if (source.recordId != source.revisionId || sentence.range.first < 0 || sentence.range.last >= text.length) continue
        val offset = sentence.range.first
        for (match in falseStart.findAll(text.text.substring(sentence.range))) {
            val start = offset + match.range.first
            val end = offset + match.range.last + 1
            if (marks.any { it.start < end && it.end > start }) continue
            val kept = match.groups[1]?.value?.length ?: match.groups[2]?.value?.length ?: 0
            removals.add(start until end - kept)
        }
    }
    if (removals.isEmpty()) return text
    return buildAnnotatedString {
        var start = 0
        for (range in removals) {
            append(text, start, range.first)
            start = range.last + 1
        }
        append(text, start, text.length)
    }
}

/** Apply versioned ranges at display time, keeping the paragraph used by search and export intact. */
internal fun spellConversationParagraph(paragraph: ConversationParagraph,
    spellings: Map<ConversationPointSource, List<NameSpelling>>,
): Pair<String, List<ReadingSpelling>> {
    val text = StringBuilder(paragraph.line.text)
    val marks = mutableListOf<ReadingSpelling>()
    for (sentence in paragraph.sentences) {
        val items = sentence.source?.let(spellings::get).orEmpty()
        if (items.isEmpty()) continue
        val (corrected, lineMarks) = spellReadableLine(sentence.line.text, items)
        val start = sentence.range.first
        text.replace(start, sentence.range.last + 1, corrected)
        marks += lineMarks.map { it.copy(start = it.start + start, end = it.end + start) }
    }
    return text.toString() to marks
}

private val numberedParticipant = Regex("^对方[ 　]*[0-9]+$")
private const val PARAGRAPH_GAP_MS = 60_000L

/** Read the supplied scene in record order, keeping coordinates in each effective version. */
internal fun readableConversation(
    fragments: List<ConversationTranscript>,
    details: Map<String, TranscriptDetail>,
): List<ConversationParagraph> = buildList {
    var previousParticipant: String? = null
    var previousAt: Long? = null
    var previousEnd: Long? = null
    var previousRoot: String? = null
    var words = StringBuilder()
    var sentences = mutableListOf<ConversationSentence>()
    var speaker = ""
    var named = false

    fun finishParagraph() {
        if (sentences.isNotEmpty()) add(ConversationParagraph(TranscriptLine(speaker, words.toString()), sentences, named))
        words = StringBuilder()
        sentences = mutableListOf()
    }

    // A correction may replace sentences or speakers. Each line keeps the recorded identity and time of the
    // transcription only while its own clock and speaker header are unchanged and the lines still align.
    fun header(raw: String): Pair<String?, String> {
        val trimmed = raw.trim()
        return transcriptClockPrefix.find(trimmed)?.value?.trim() to transcriptLine(trimmed).speaker
    }
    class Alignment(val clock: (Int) -> Boolean, val speaker: (Int) -> Boolean, val words: (Int) -> Boolean)
    fun alignment(fragment: ConversationTranscript, sourceMatches: Boolean): Alignment {
        if (!fragment.corrected) return Alignment({ sourceMatches }, { sourceMatches }, { sourceMatches })
        val recordedLines = fragment.record.body.split('\n')
        val recorded = recordedLines.map(::header)
        val current = fragment.lines.map(::header)
        val aligned = recorded.size == current.size
        return Alignment({ aligned && recorded[it].first == current[it].first }, { aligned && recorded[it] == current[it] },
            { aligned && recorded[it].first == current[it].first &&
                transcriptLine(recordedLines[it]).text == transcriptLine(fragment.lines[it]).text })
    }
    // A line moved to another numbered speaker takes the identity that speaker has elsewhere in this scene.
    val sceneIdentities = mutableMapOf<Pair<String, String>, TranscriptParticipant>()
    for (fragment in fragments) {
        val detail = details[fragment.record.id] ?: continue
        val sourceMatches = detail.body.split('\n').map { transcriptLine(it).text } == fragment.lines.map { transcriptLine(it).text }
        val matches = alignment(fragment, sourceMatches)
        for ((index, identity) in detail.participants) if (matches.speaker(index)) {
            val speaker = fragment.lines.getOrNull(index)?.let(::transcriptLine)?.speaker ?: continue
            sceneIdentities.putIfAbsent(identity.conversationId to speaker, identity)
        }
    }

    for (fragment in fragments) {
        val record = fragment.record
        val detail = details[record.id]
        val body = if (fragment.corrected) fragment.revision.body else detail?.body ?: fragment.revision.body
        val lines = body.split('\n').map(::transcriptLine)
        val sourceMatches = lines.map { it.text } == fragment.lines.map { transcriptLine(it).text }
        val matches = alignment(fragment, sourceMatches)
        // The chunk's scene, also when every speaker in it was changed: its sentences still sit at their recorded clocks.
        val scene = (detail?.participants?.entries?.firstOrNull { matches.speaker(it.key) }
            ?: detail?.participants?.entries?.firstOrNull { matches.clock(it.key) })?.value?.conversationId
        val relisten = detail?.relisten.orEmpty().takeIf { !fragment.corrected && sourceMatches }.orEmpty()
        for ((index, original) in lines.withIndex()) {
            val line = if (index in relisten) original.copy(text = relisten[index] ?: continue) else {
                if (!original.isReadableSpeech()) continue
                original
            }
            val alias = fragment.alias(index)?.name?.takeIf { sourceMatches }
            val displaySpeaker = alias ?: line.speaker
            val identity = detail?.participants?.get(index)?.takeIf { matches.speaker(index) }
                ?: scene?.takeIf { !matches.speaker(index) }?.let { sceneIdentities[it to line.speaker] }
            val participant = when {
                line.speaker == SPEAKER_ME -> "self"
                identity != null -> "scene:${identity.conversationId}:${identity.number}"
                numberedParticipant.matches(line.speaker) -> "root:${record.id}:${line.speaker}"
                else -> null
            }
            val at = detail?.spokenAt?.get(index)?.takeIf { matches.clock(index) }
            val sameRoot = previousRoot == record.id
            val gap = if (at != null && previousAt != null) at - previousAt
                else if (sameRoot) 0 else record.start - (previousEnd ?: record.start)
            val continues = sentences.isNotEmpty() && participant != null && participant == previousParticipant &&
                displaySpeaker == speaker && gap <= PARAGRAPH_GAP_MS
            // An identical, overlapping clock at a fragment boundary is a duplicate. Untimed repeats remain readable.
            if (continues && !sameRoot && at != null && gap == 0L && sentences.last().line.text == line.text) continue
            // Break only between source lines, so a new paragraph always retains
            // its own first sentence, clock and playback identity.
            val separator = if (continues) transcriptSeparator(sentences.last().line.text, line.text) else ""
            if (!continues || sentences.size >= 6 || words.length + separator.length + line.text.length > 120) {
                finishParagraph()
                speaker = displaySpeaker
                named = alias != null
            } else {
                words.append(separator)
            }
            val start = words.length
            words.append(line.text)
            sentences += ConversationSentence(line, fragment.source(index).takeIf { sourceMatches },
                // Unchanged words at an unchanged clock still play the recorded sentence, as after a speaker change.
                detail?.audio?.get(index)?.takeIf { sourceMatches && matches.words(index) }, start until words.length, at,
                // The stored text carries the clocks. The audio index's own rendering of it may not.
                fragment.lines.getOrNull(index)?.takeIf { sourceMatches }?.let(::transcriptClockLabel))
            previousParticipant = participant
            previousAt = at
            previousEnd = record.end ?: record.start
            previousRoot = record.id
        }
    }
    finishParagraph()
}

/** Anchor only the first readable turn in each occupied ten-minute interval. */
internal fun conversationChapterIndices(starts: List<Long>): List<Int> {
    val interval = 10 * 60_000L
    if (starts.isEmpty() || starts.last() - starts.first() < 2 * interval) return emptyList()
    return starts.indices.distinctBy { (starts[it] - starts.first()) / interval }
}

internal fun conversationChapters(
    turns: List<ConversationParagraph>, transcripts: List<ConversationTranscript>, details: Map<String, TranscriptDetail>,
): List<Pair<Int, Long>> {
    val byId = transcripts.associateBy { it.record.id }
    val times = turns.map { turn ->
        val source = turn.sentences.firstOrNull()?.source ?: return emptyList()
        val transcript = byId[source.recordId]?.takeIf { it.revision.id == source.revisionId } ?: return emptyList()
        val speech = details[source.recordId]?.spokenAt?.get(source.lineIndex)?.takeUnless { transcript.corrected }
        speech ?: transcript.record.start
    }
    return conversationChapterIndices(times).map { it to times[it] }
}
