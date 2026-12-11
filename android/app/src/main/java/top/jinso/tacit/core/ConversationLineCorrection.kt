package top.jinso.tacit.core

import org.json.JSONObject

internal const val LINE_CORRECTION_KEY = "conversation_line_correction"
internal const val LINE_CORRECTION_CONFLICT = "/corrects 转写版本已更新"

internal data class TranscriptLineCorrection(val expectedRevisionId: String, val lineIndex: Int, val originalText: String) {
    fun wire(): JSONObject = JSONObject()
        .put("expected_revision_id", expectedRevisionId)
        .put("line_index", lineIndex)
        .put("original_text", originalText)

    companion object {
        fun read(record: JSONObject): TranscriptLineCorrection? {
            val meta = record.optJSONObject("context")?.optJSONObject("extra")
                ?.optJSONObject(LINE_CORRECTION_KEY) ?: return null
            val revision = meta.optString("expected_revision_id")
            val index = (meta.opt("line_index") as? Int) ?: return null
            val text = meta.opt("original_text") as? String ?: return null
            if (meta.length() != 3 || !revision.matches(Regex("[0-9A-HJKMNP-TV-Z]{26}")) || index < 0 ||
                trimLineText(text).isEmpty() || '\n' in text || '\r' in text) return null
            return TranscriptLineCorrection(revision, index, text)
        }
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
