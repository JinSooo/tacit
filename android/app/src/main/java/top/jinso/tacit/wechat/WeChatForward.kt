package top.jinso.tacit.wechat

import top.jinso.tacit.core.Draft
import top.jinso.tacit.sources.Sources
import org.json.JSONObject
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.time.DateTimeException
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

internal data class WeChatMessage(
    val sender: String, val time: ZonedDateTime, val body: String, val localMinute: LocalDateTime,
)

internal const val WECHAT_APP = "com.tencent.mm"

/** The Hub's guess at which chat a forwarded export came from; [speakers] maps export names to "is the user". */
internal data class WeChatChatMatch(val chat: String?, val speakers: Map<String, Boolean>) {
    companion object {
        fun decode(json: JSONObject): WeChatChatMatch {
            val chat = if (json.isNull("chat")) null else json.optString("chat").trim().takeIf(String::isNotEmpty)
            val speakers = json.optJSONObject("speakers")
            val known = speakers?.keys()?.asSequence()?.mapNotNull { name ->
                when (speakers.optString(name)) {
                    "me" -> name to true
                    "other" -> name to false
                    else -> null
                }
            }?.toMap().orEmpty()
            return WeChatChatMatch(chat, known)
        }
    }
}

// Chinese WeChat writes "·name" over "2026年2月3日 01:02"; the English interface writes "2026-12-1 10:21",
// or "2026/12/11 10:21" in Android WeChat 8.0.80. The Mac app also carries padded variants, so spacing and
// zero padding are accepted; field values stay strict.
private val messageHeader = Regex(
    """(?m)^·([^\n]+)\n[ \t]*(?:([0-9]{4})年([0-9]{1,2})月([0-9]{1,2})日|([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2}))""" +
        """[ \t]+([0-9]{1,2}):([0-9]{2})[ \t]*\n""",
)
private val identityMinute = DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm", Locale.ROOT)

/** Kotlin whitespace plus NEL; the Mac port trims exactly this set around senders and bodies. */
private fun Char.isExportSpace() = isWhitespace() || this == '\u0085'

internal fun parseWeChatTranscript(raw: String, zone: ZoneId): List<WeChatMessage>? {
    val text = raw.removePrefix("\uFEFF").replace("\r\n", "\n")
    // Blank lines may precede the first message; any other text before it means this is not an export.
    val start = text.indexOfFirst { !it.isExportSpace() }
    if (start < 0) return null
    var header = messageHeader.find(text, start)?.takeIf { it.range.first == start }
    if (header == null) return null
    val messages = mutableListOf<WeChatMessage>()
    while (header != null) {
        val (name, year, month, day, numericYear, numericMonth, numericDay, hour, minuteOfHour) = header.destructured
        val sender = name.trim { it.isExportSpace() }
        if (sender.isEmpty()) return null
        val minute = try {
            LocalDateTime.of(
                year.ifEmpty { numericYear }.toInt(), month.ifEmpty { numericMonth }.toInt(), day.ifEmpty { numericDay }.toInt(),
                hour.toInt(), minuteOfHour.toInt(),
            )
        } catch (_: DateTimeException) {
            return null
        }
        val offset = header.range.last + 1
        header = header.next()
        val body = text.substring(offset, header?.range?.first ?: text.length).trim { it.isExportSpace() }
        messages += WeChatMessage(sender, minute.atZone(zone), body, minute)
    }
    return messages
}

// "[Photo]" is what older English-interface exports wrote; current ones write "[Image]".
private val mediaPlaceholder = Regex("""\[(?:图片|视频|Image|Photo|Video)] +\S.*""")

internal fun skipWeChatMedia(body: String): Boolean {
    val lines = body.lineSequence().map(String::trim).filter(String::isNotEmpty)
    val first = lines.firstOrNull() ?: return false
    return mediaPlaceholder.matches(first) && lines.all(mediaPlaceholder::matches)
}

// ECMAScript whitespace, matching chatKey in the Hub, including NBSP, ideographic space and BOM.
private val chatWhitespace = Regex("[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]")
private val grapheme = Regex("\\X")

internal fun weChatTitleForStorage(text: String): String {
    val line = chatWhitespace.replace(text, " ").trim().replace(Regex(" +"), " ")
    if (line.codePointCount(0, line.length) <= 200) return line
    var used = 0
    val prefix = grapheme.findAll(line).takeWhile {
        used += it.value.codePointCount(0, it.value.length)
        used <= 199
    }.lastOrNull()?.range?.last?.plus(1) ?: 0
    return line.substring(0, prefix) + "…"
}

internal fun weChatSourceRef(chat: String, sender: String, fromMe: Boolean, minute: String, body: String, occurrence: Int): String {
    val input = listOf(chatWhitespace.replace(chat, ""), if (fromMe) "\u0001me" else sender, minute, body, occurrence.toString())
        .joinToString("\u0000")
    val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
    return "wxf:" + digest.take(12).joinToString("") { "%02x".format(it) }
}

internal data class WeChatRecord(val draft: Draft, val time: ZonedDateTime)

internal data class WeChatBatch(val messages: List<WeChatMessage>) {
    val speakers = messages.groupingBy { it.sender }.eachCount().entries
        .sortedByDescending { it.value }.map { it.key }
    private val textMessages = messages.filterNot { skipWeChatMedia(it.body) }
    val skipped = messages.size - textMessages.size

    // A transcript has no chat identifier. Retrying the same batch must still be a no-op
    // if its remembered label or owner has changed, or its records were deleted.
    val identity: String by lazy {
        val digest = MessageDigest.getInstance("SHA-256")
        val size = ByteBuffer.allocate(Int.SIZE_BYTES)
        for (message in messages) for (field in listOf(message.sender, identityMinute.format(message.localMinute), message.body)) {
            val bytes = field.toByteArray(Charsets.UTF_8)
            size.clear()
            digest.update(size.putInt(bytes.size).array())
            digest.update(bytes)
        }
        digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun others(owners: Set<String>): Set<String> = speakers.filterNot(owners::contains).toSet()

    fun records(chat: String, owners: Set<String>): List<WeChatRecord> {
        data class OccurrenceKey(val sender: String, val minute: String, val body: String)
        val occurrences = mutableMapOf<OccurrenceKey, Int>()
        val others = others(owners)
        val group = others.size > 1 || (others.size == 1 && chat != others.single())
        return textMessages.map { message ->
            val minute = identityMinute.format(message.localMinute)
            val key = OccurrenceKey(message.sender, minute, message.body)
            val occurrence = occurrences.getOrDefault(key, 0)
            occurrences[key] = occurrence + 1
            val fromMe = message.sender in owners
            val who = if (fromMe) "我" else message.sender
            val draft = Draft(
                source = Sources.WECHAT,
                title = "微信 · $chat · $who",
                body = message.body,
                start = message.time.toInstant().toEpochMilli(),
                app = WECHAT_APP,
                sourceRef = weChatSourceRef(chat, message.sender, fromMe, minute, message.body, occurrence),
                method = "file",
                chat = chat,
                extra = mapOf("sender" to who, "from_me" to if (fromMe) 1 else 0, "group" to if (group) 1 else 0, "import" to "forward"),
            )
            WeChatRecord(draft, message.time)
        }
    }
}

/** Read permission is established from the existing pairing before invoking the URI opener. */
internal inline fun <T, R> readWeChatShare(destination: T?, open: (T) -> R): R? = destination?.let(open)
