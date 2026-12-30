package top.jinso.tacit.core

import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings

internal const val SPEAKER_ME = "我"
internal const val SPEAKER_OTHER = "对方"
internal const val QUIET_REPLY_LABEL = "说话人未确认"
private const val SPEAKER_OTHERS = "其他人"
private val numberedSpeaker = Regex("^$SPEAKER_OTHER[ 　]*([0-9]+)$")
internal val transcriptClockPrefix = Regex("^\\[\\d{2}:\\d{2}:\\d{2}\\]\\s*")
private val cjkEdge = Regex("[\\p{IsHan}\\p{IsHiragana}\\p{IsKatakana}\\p{IsHangul}ー]")
private val filler = Regex("(?i)(?:嗯|啊|呃|额|噢|哦|uh|um|hmm)+")
private val noise = Regex("[\\s\\p{P}\\p{S}]")

internal fun speakerNumber(number: Int) = "$SPEAKER_OTHER $number"

internal fun speakerDisplayName(speaker: String, lang: AppLang, strings: UiStrings): String {
    if (lang == AppLang.ZH) return speaker
    return when (speaker) {
        SPEAKER_ME -> strings.text(R.string.speaker_me)
        QUIET_REPLY_LABEL -> strings.text(R.string.speaker_unidentified)
        SPEAKER_OTHER, SPEAKER_OTHERS -> strings.text(R.string.speaker_others)
        else -> numberedSpeaker.matchEntire(speaker)?.groupValues?.get(1)
            ?.let { strings.text(R.string.speaker_number, it) } ?: speaker
    }
}

private val storedSpeakerPrefix =
    Regex("""(?m)^([ \t]*(?:\[\d{2}:\d{2}:\d{2}\][ \t]*)?)($SPEAKER_ME|$QUIET_REPLY_LABEL|$SPEAKER_OTHERS|$SPEAKER_OTHER(?:[ 　]*[0-9]+)?)([:：])""")
private val storedAiMePrefix = Regex("""(?m)^([ \t]*)\[$SPEAKER_ME\](?=\s|$)""")

internal fun localizeTranscriptLines(body: String, lang: AppLang, strings: UiStrings): String {
    if (lang == AppLang.ZH) return body
    val spoken = storedSpeakerPrefix.replace(body) { match ->
        val (prefix, speaker, colon) = match.destructured
        "$prefix${speakerDisplayName(speaker, lang, strings)}$colon"
    }
    return storedAiMePrefix.replace(spoken) { match ->
        "${match.groupValues[1]}[${strings.text(R.string.speaker_me)}]"
    }
}

internal data class TranscriptLine(val speaker: String, val text: String)

private val sessionMarker = Regex("(?:^|\n\n)\\[($SPEAKER_ME|AI)] ")

/** An AI session body split by speaker for display. Text before the first marker continues an earlier part and has no speaker. */
internal fun sessionTurns(body: String): List<TranscriptLine> =
    sessionTurnRanges(body).map { (speaker, words) -> TranscriptLine(speaker, body.substring(words)) }

/** The speaker of each of [sessionTurns] and where the words sit in the stored body. */
internal fun sessionTurnRanges(body: String): List<Pair<String, IntRange>> {
    fun words(from: Int, to: Int): IntRange {
        val start = (from until to).firstOrNull { !body[it].isWhitespace() } ?: return from until from
        return start..(start until to).last { !body[it].isWhitespace() }
    }
    val marks = sessionMarker.findAll(body).toList()
    val lead = words(0, marks.firstOrNull()?.range?.first ?: 0)
    return listOf("" to lead).filterNot { it.second.isEmpty() } + marks.mapIndexed { index, mark ->
        mark.groupValues[1] to words(mark.range.last + 1, marks.getOrNull(index + 1)?.range?.first ?: body.length)
    }
}

/** Where the spoken words around [range] sit in a stored transcript or session, without its clocks and speaker marks. */
internal fun spokenWords(body: String, range: IntRange, session: Boolean): IntRange? {
    val words = if (session) {
        val marks = sessionMarker.findAll(body).toList()
        val from = marks.lastOrNull { it.range.last < range.first }?.let { it.range.last + 1 } ?: 0
        val to = marks.firstOrNull { it.range.first >= range.first }?.range?.first ?: body.length
        from until to
    } else {
        val from = body.lastIndexOf('\n', range.first - 1) + 1
        val to = body.indexOf('\n', range.last + 1).takeIf { it >= 0 } ?: body.length
        val line = body.substring(from, to)
        (from + line.indexOf(transcriptLine(line).text)) until to
    }
    return words.takeIf { range.first >= it.first && range.last <= it.last }
}

/** WeChat keeps one message per record, titled "微信 · chat · speaker". The speaker of a [TranscriptLine] is the sender. */
internal fun chatOf(source: String, title: String): Pair<String, String>? {
    if (source != "mac.wechat" && source != "windows.wechat") return null
    val parts = title.split(" · ", limit = 3)
    return if (parts.size == 3) parts[1] to parts[2] else null
}

internal fun transcriptLine(line: String): TranscriptLine {
    val trimmed = line.trim()
    val payload = trimmed.replaceFirst(transcriptClockPrefix, "")
    val ascii = payload.indexOf(':')
    val fullWidth = payload.indexOf('：')
    val prefix = if (ascii > 0 && (fullWidth < 0 || ascii < fullWidth)) payload.take(ascii).trim() else ""
    val canonical = prefix == SPEAKER_ME || prefix == SPEAKER_OTHER || prefix == SPEAKER_OTHERS || numberedSpeaker.matches(prefix)
    val colon = if (canonical) ascii else fullWidth
    if (colon <= 0) return TranscriptLine("", trimmed)
    val speaker = payload.take(colon).trim()
    return TranscriptLine(speaker, payload.substring(colon + 1).trim())
}

/** Display-only cleanup. Original text stays available verbatim. */
fun readableTranscript(body: String, relisten: Map<Int, String?> = emptyMap()): String =
    readableTranscriptTurns(body, relisten).joinToString("\n\n") { (line) ->
        if (line.speaker.isBlank()) line.text else "${line.speaker}：${line.text}"
    }

internal data class TranscriptTurn(val line: TranscriptLine, val sourceLines: List<Int>)

internal fun TranscriptLine.isReadableSpeech(): Boolean {
    if (speaker.isEmpty()) return text.isNotBlank()
    val compact = text.replace(noise, "")
    return compact.isNotEmpty() && !filler.matches(compact)
}

internal fun transcriptSeparator(previous: String, next: String): String {
    val left = previous.codePoints().toArray().lastOrNull(Character::isLetterOrDigit)
    val right = next.codePoints().toArray().firstOrNull(Character::isLetterOrDigit)
    val cjk = left != null && right != null &&
        cjkEdge.matches(String(Character.toChars(left))) && cjkEdge.matches(String(Character.toChars(right)))
    return when {
        cjk && previous.last() in "。！？、，；：!?….,;:" -> ""
        cjk -> "，"
        else -> " "
    }
}

internal fun readableTranscriptTurns(body: String, relisten: Map<Int, String?> = emptyMap()): List<TranscriptTurn> {
    val turns = mutableListOf<TranscriptTurn>()
    for ((index, raw) in body.splitToSequence('\n').withIndex()) {
        val original = transcriptLine(raw)
        val line = if (index in relisten) original.copy(text = relisten[index] ?: continue) else {
            if (!original.isReadableSpeech()) continue
            original
        }
        val previous = turns.lastOrNull()
        if (line.speaker.isNotEmpty() && previous?.line?.speaker == line.speaker) {
            val words = previous.line.text
            turns[turns.lastIndex] = TranscriptTurn(
                previous.line.copy(text = words + transcriptSeparator(words, line.text) + line.text),
                previous.sourceLines + index,
            )
        } else turns += TranscriptTurn(line, listOf(index))
    }
    return turns
}
