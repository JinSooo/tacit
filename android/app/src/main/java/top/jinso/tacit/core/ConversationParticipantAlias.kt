package top.jinso.tacit.core

private val participantPrefix = Regex("^([ \\t　]*(?:\\[\\d\\d:\\d\\d:\\d\\d\\][ \\t　]*)?)对方[ \\t　]*([0-9]+)([：:])")
private val invalidNameCharacter = Regex("[\\p{Cc}\\p{Cs}\\u2028\\u2029：:\\[\\]]")
private const val unicodeSpace = "[\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]"
private val edgeSpace = Regex("^$unicodeSpace+|$unicodeSpace+$")
private val systemName = Regex("^(?:我|对方(?:$unicodeSpace*[0-9]+)?|me|speaker$unicodeSpace*[0-9]+)$", RegexOption.IGNORE_CASE)
internal val conversationSceneId = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

internal fun numberedParticipant(line: String): String? =
    participantPrefix.find(line)?.groupValues?.get(2)?.trimStart('0')?.takeIf(String::isNotEmpty)

internal fun normalizeParticipantName(input: String): String? {
    if (invalidNameCharacter.containsMatchIn(input)) return null
    val name = input.replace(edgeSpace, "")
    return name.takeIf { it.codePointCount(0, it.length) <= 32 && !systemName.matches(it) && Secrets.redact(it).text == it }
}

internal fun displayParticipantLine(line: String, name: String): String {
    val header = participantPrefix.find(line) ?: return line
    return header.groupValues[1] + name + header.groupValues[3] + line.substring(header.range.last + 1)
}

internal data class ParticipantAlias(val participant: String, val name: String?, val revision: String, val private: Boolean = false)
