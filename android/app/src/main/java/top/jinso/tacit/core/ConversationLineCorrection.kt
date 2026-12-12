package top.jinso.tacit.core

import org.json.JSONObject

internal const val LINE_CORRECTION_KEY = "conversation_line_correction"
internal const val LINE_CORRECTION_CONFLICT = "/corrects 转写版本已更新"

internal const val SPEAKER_CORRECTION_KEY = "conversation_speaker_correction"

/**
 * One sentence edit. With [originalSpeaker] it changes only who said the line: display and attribution,
 * never voices, the self speaker or transcription decisions.
 */
internal data class TranscriptLineCorrection(
    val expectedRevisionId: String, val lineIndex: Int, val originalText: String, val originalSpeaker: String? = null,
) {
    val key get() = if (originalSpeaker == null) LINE_CORRECTION_KEY else SPEAKER_CORRECTION_KEY

    fun wire(): JSONObject = JSONObject()
        .put("expected_revision_id", expectedRevisionId)
        .put("line_index", lineIndex)
        .put("original_text", originalText)
        .also { meta -> originalSpeaker?.let { meta.put("original_speaker", it) } }

    companion object {
        fun read(record: JSONObject): TranscriptLineCorrection? {
            val extra = record.optJSONObject("context")?.optJSONObject("extra") ?: return null
            val text = extra.has(LINE_CORRECTION_KEY)
            if (text == extra.has(SPEAKER_CORRECTION_KEY)) return null
            val meta = extra.optJSONObject(if (text) LINE_CORRECTION_KEY else SPEAKER_CORRECTION_KEY) ?: return null
            val revision = meta.optString("expected_revision_id")
            val index = (meta.opt("line_index") as? Int) ?: return null
            val original = meta.opt("original_text") as? String ?: return null
            val speaker = if (text) null else meta.opt("original_speaker") as? String ?: return null
            if (meta.length() != (if (text) 3 else 4) || !revision.matches(Regex("[0-9A-HJKMNP-TV-Z]{26}")) || index < 0 ||
                trimLineText(original).isEmpty() || '\n' in original || '\r' in original ||
                speaker != null && !storedSpeakerLabel.matches(speaker)) return null
            return TranscriptLineCorrection(revision, index, original, speaker)
        }
    }
}

private val storedSpeakerLabel = Regex("""我|对方(?:[ \t\u3000]*[0-9]+)?""")
private val canonicalSpeakerLabel = Regex("""我|对方|对方 [1-9][0-9]*""")
private val transcriptClock = Regex("""^[ \t\u3000]*\[\d{2}:\d{2}:\d{2}\][ \t\u3000]*""")
private val speakerLabelAhead = Regex("""^([ \t\u3000]*)(我|对方(?:[ \t\u3000]*[0-9]+)?)(?=[：:])""")

/** The stored speaker label of a line, with the clock and lead space before it and the colon and rest after it. */
internal data class TranscriptSpeaker(val head: String, val label: String, val tail: String)

internal fun transcriptSpeaker(raw: String): TranscriptSpeaker? {
    val clock = transcriptClock.find(raw)?.value.orEmpty()
    val match = speakerLabelAhead.find(raw.substring(clock.length)) ?: return null
    val head = clock + match.groupValues[1]
    return TranscriptSpeaker(head, match.groupValues[2], raw.substring(head.length + match.groupValues[2].length))
}

/** "对方2" and "对方 02" are the same participant as "对方 2". */
internal fun canonicalSpeaker(label: String): String {
    val digits = Regex("""^对方[ \t\u3000]*([0-9]+)$""").find(label)?.groupValues?.get(1) ?: return label
    return "对方 " + digits.trimStart('0').ifEmpty { "0" }
}

internal fun replaceTranscriptSpeaker(revisionId: String?, body: String?, edit: TranscriptLineCorrection, speaker: String): String {
    val lines = body?.split('\n')?.toMutableList()
    val raw = lines?.getOrNull(edit.lineIndex)
    val text = raw?.let(::editableTranscriptLine)?.text
    if (revisionId != edit.expectedRevisionId || text != edit.originalText) throw TranscriptLineConflict(revisionId, text)
    val parts = requireNotNull(transcriptSpeaker(raw)) { "这句没有说话人" }
    if (parts.label != edit.originalSpeaker) throw TranscriptLineConflict(revisionId, text)
    require(canonicalSpeakerLabel.matches(speaker) && canonicalSpeaker(parts.label) != speaker) { "说话人无效" }
    lines[edit.lineIndex] = parts.head + speaker + parts.tail
    return lines.joinToString("\n")
}

/** The new label if only this line's speaker changed between [comparison] and [after]. */
internal fun changedTranscriptSpeaker(
    before: String, after: String, edit: TranscriptLineCorrection, comparison: String = before,
): String? {
    val original = before.split('\n').getOrNull(edit.lineIndex) ?: return null
    if (editableTranscriptLine(original).text != edit.originalText || transcriptSpeaker(original)?.label != edit.originalSpeaker) return null
    val previous = comparison.split('\n').getOrNull(edit.lineIndex) ?: return null
    val previousSpeaker = transcriptSpeaker(previous)?.label ?: return null
    val speaker = after.split('\n').getOrNull(edit.lineIndex)?.let(::transcriptSpeaker)?.label ?: return null
    val reconstructed = runCatching {
        replaceTranscriptSpeaker(edit.expectedRevisionId, comparison,
            edit.copy(originalText = editableTranscriptLine(previous).text, originalSpeaker = previousSpeaker), speaker)
    }.getOrNull()
    return speaker.takeIf { reconstructed == after }
}

/** Either kind of sentence edit: the replaced text or the new speaker, or null if more than that changed. */
internal fun changedTranscriptLine(
    before: String, after: String, edit: TranscriptLineCorrection, comparison: String = before,
): String? = if (edit.originalSpeaker == null) changedTranscriptText(before, after, edit, comparison)
    else changedTranscriptSpeaker(before, after, edit, comparison)

internal data class SpeakerChoice(val speaker: String, val name: String?)

/** This recording's speakers plus "我", named where the conversation gave a name. The current speaker is left out. */
internal fun speakerChoices(body: String, lineIndex: Int, names: Map<String, String>, original: String?):
    Pair<List<SpeakerChoice>, SpeakerChoice?> {
    val line = body.split('\n').getOrNull(lineIndex) ?: return emptyList<SpeakerChoice>() to null
    return speakerChoices(transcriptSpeakerLabels(body), line, names, original)
}

/** The speakers of one version, plus "我". Scan a version once, not once per line. */
internal fun transcriptSpeakerLabels(body: String): Set<String> =
    body.split('\n').mapNotNullTo(linkedSetOf("我")) { line -> transcriptSpeaker(line)?.label?.let(::canonicalSpeaker) }

internal fun speakerChoices(seen: Set<String>, line: String, names: Map<String, String>, original: String?):
    Pair<List<SpeakerChoice>, SpeakerChoice?> {
    val current = transcriptSpeaker(line)?.label?.let(::canonicalSpeaker) ?: return emptyList<SpeakerChoice>() to null
    fun rank(label: String) = when (label) { "我" -> -1L; "对方" -> Long.MAX_VALUE; else -> label.drop(3).toLongOrNull() ?: Long.MAX_VALUE }
    fun choice(label: String) = SpeakerChoice(label, names[label.drop(3)])
    val restore = original?.let(::canonicalSpeaker)?.takeIf { it != current && canonicalSpeakerLabel.matches(it) }?.let(::choice)
    return seen.filter { it != current && canonicalSpeakerLabel.matches(it) }.sortedBy(::rank).map(::choice) to restore
}

/**
 * Picker titles. A name shared by two different people also shows who is who; the same person offered both as a
 * choice and as the way back is one person.
 */
internal fun speakerChoiceTitles(choices: List<SpeakerChoice>, display: (String) -> String): List<String> {
    val shared = choices.filter { it.name != null }.groupBy({ it.name!! }, { it.speaker })
        .filterValues { it.toSet().size > 1 }.keys
    return choices.map { choice ->
        val name = choice.name ?: return@map display(choice.speaker)
        if (name in shared) "$name · ${display(choice.speaker)}" else name
    }
}

internal class TranscriptLineConflict(val revisionId: String?, val currentText: String?) : IllegalStateException()
internal data class RejectedConversationLine(val input: String, val awaiting: TranscriptLineConflict?)
internal data class EditableTranscriptLine(val prefix: String, val text: String, val ending: String) {
    fun replacingText(input: String): String? {
        val replacement = validLineText(input) ?: return null
        if (replacement == trimLineText(text)) return null
        val updated = prefix + replacement + ending
        return updated.takeIf { editableTranscriptLine(it).prefix == prefix }
    }
}

private val lineHeader = Regex("""^([ \t\u3000]*\[\d{2}:\d{2}:\d{2}\][ \t\u3000]*)?([ \t\u3000]*(?:(?:我|对方(?:[ \t\u3000]*[0-9]+)?)[：:]|[^：\r\n]+：))?[ \t\u3000]*""")
private val edgeSpace = Regex("""^[ \t\r\n\u000B\u000C\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+|[ \t\r\n\u000B\u000C\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$""")
private val invalidLineCharacter = Regex("""[\p{Cc}\p{Cs}\u2028\u2029]""")

internal fun editableTranscriptLine(raw: String): EditableTranscriptLine {
    val ending = if (raw.endsWith('\r')) "\r" else ""
    val line = raw.dropLast(ending.length)
    val prefix = lineHeader.find(line)?.value.orEmpty()
    return EditableTranscriptLine(prefix, line.drop(prefix.length), ending)
}

internal fun trimLineText(text: String): String = text.replace(edgeSpace, "")

internal fun validLineText(text: String): String? {
    if (invalidLineCharacter.containsMatchIn(text)) return null
    val value = trimLineText(text)
    return value.takeIf { it.isNotEmpty() && it.codePointCount(0, it.length) <= 1_000 }
}

internal fun replaceTranscriptLine(revisionId: String?, body: String?, edit: TranscriptLineCorrection, input: String): String {
    val lines = body?.split('\n')?.toMutableList()
    val line = lines?.getOrNull(edit.lineIndex)?.let(::editableTranscriptLine)
    if (revisionId != edit.expectedRevisionId || line?.text != edit.originalText) {
        throw TranscriptLineConflict(revisionId, line?.text)
    }
    val updated = checkNotNull(lines)
    updated[edit.lineIndex] = requireNotNull(line.replacingText(input))
    return updated.joinToString("\n")
}

internal fun changedTranscriptText(
    before: String, after: String, edit: TranscriptLineCorrection, comparison: String = before,
): String? {
    val original = before.split('\n').getOrNull(edit.lineIndex)?.let(::editableTranscriptLine) ?: return null
    if (original.text != edit.originalText) return null
    val previous = comparison.split('\n').getOrNull(edit.lineIndex)?.let(::editableTranscriptLine) ?: return null
    val line = after.split('\n').getOrNull(edit.lineIndex) ?: return null
    if (!line.startsWith(previous.prefix) || !line.endsWith(previous.ending)) return null
    val replacement = line.substring(previous.prefix.length, line.length - previous.ending.length)
    val reconstructed = runCatching {
        replaceTranscriptLine(edit.expectedRevisionId, comparison, edit.copy(originalText = previous.text), replacement)
    }.getOrNull()
    return replacement.takeIf { reconstructed == after }
}

/** Earlier text of edited lines, and the earliest speaker of lines whose speaker now differs. */
internal data class PreviousTranscriptEdits(val texts: Map<Int, String>, val speakers: Map<Int, String>)

internal fun currentSpeakerChanges(body: String, earliest: Map<Int, String>): Map<Int, String> {
    val lines = body.split('\n')
    return earliest.filter { (index, speaker) ->
        lines.getOrNull(index)?.let(::transcriptSpeaker)?.let { canonicalSpeaker(it.label) != speaker } == true
    }
}

internal data class TranscriptVersion(val id: String, val body: String, val edit: TranscriptLineCorrection?, val parent: String?)

/** The same walk as the hub: only consecutive versions whose edit changed exactly one line, in the way it says. */
internal fun previousTranscriptEdits(root: String, current: TranscriptVersion, version: (String) -> TranscriptVersion?): PreviousTranscriptEdits {
    val texts = mutableMapOf<Int, String>()
    val speakers = mutableMapOf<Int, String>()
    val seen = mutableSetOf<String>()
    var at = current
    while (at.parent == root) {
        val edit = at.edit ?: break
        if (!seen.add(edit.expectedRevisionId)) break
        val prior = version(edit.expectedRevisionId) ?: break
        if (changedTranscriptLine(prior.body, at.body, edit) == null) break
        if (edit.originalSpeaker != null) speakers[edit.lineIndex] = canonicalSpeaker(edit.originalSpeaker)
        else if (edit.lineIndex !in texts) texts[edit.lineIndex] = edit.originalText
        at = prior
    }
    return PreviousTranscriptEdits(texts, currentSpeakerChanges(current.body, speakers))
}

/**
 * The refused version this one is built on, itself included, following each sentence edit's base revision.
 * Everything built on a refused version leaves display and upload with it; the newest such edit becomes a draft.
 */
internal fun rejectedEditBase(id: String, base: (String) -> String?, rejected: (String) -> Boolean): String? {
    val seen = mutableSetOf<String>()
    var revision: String? = id
    while (revision != null && seen.add(revision)) {
        if (rejected(revision)) return revision
        revision = base(revision)
    }
    return null
}
