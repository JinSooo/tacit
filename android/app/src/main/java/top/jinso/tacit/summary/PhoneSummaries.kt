package top.jinso.tacit.summary

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.ParticipantAlias
import top.jinso.tacit.core.numberedParticipant
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.i18n.speechUnits
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.text.SimpleDateFormat
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Date
import java.util.Locale

internal data class SummaryRecording(val id: String, val start: Long, val end: Long?, val app: String?, val private: Boolean)

internal data class SummaryGroup(val id: String, val recordIds: List<String>, val start: Long, val end: Long, val app: String?, val private: Boolean)

/** The hub's groupConversations for one device: sorted by start, joined while the next starts within 10 minutes of the end. */
internal fun groupConversations(records: List<SummaryRecording>): List<SummaryGroup> {
    val out = mutableListOf<SummaryGroup>()
    val ordered = records.sortedWith(compareBy<SummaryRecording> { it.start }.thenBy { it.id })
    var index = 0
    while (index < ordered.size) {
        val first = ordered[index]
        var end = first.start
        var private = false
        val ids = mutableListOf<String>()
        do {
            val r = ordered[index++]
            ids.add(r.id)
            end = maxOf(end, r.start, r.end ?: r.start)
            if (r.private) private = true
        } while (index < ordered.size && first.app == ordered[index].app && ordered[index].start - end <= SummaryRules.GAP_MS)
        out += SummaryGroup(first.id, ids, first.start, end, first.app, private)
    }
    return out
}

internal data class SummaryLine(val text: String, val source: ConversationPointSource? = null, val originalText: String = text)

/** One readable turn of a record, with each utterance still addressable. */
internal data class SummaryTurn(val at: Long, val speaker: String, val lines: List<SummaryLine>)

internal data class SummaryTranscript(
    val record: HistoryRecord, val correction: HistoryRecord?, val aliases: Map<String, ParticipantAlias>,
)

/** Read the audio index once for the whole scene. Edited and explicitly named lines use the Vault version. */
internal fun summaryGroupTurns(records: List<SummaryTranscript>, render: (Map<String, String>) -> Map<String, String>): List<SummaryTurn> {
    val originals = buildMap {
        for ((record, correction, names) in records) if (correction == null && names.isEmpty()) put(record.id, record.body)
    }
    val rendered = if (originals.isEmpty()) emptyMap() else render(originals)
    return records.flatMap { (record, correction, names) ->
        summaryTurns(record, correction, rendered[record.id] ?: record.body, names)
    }
}

internal fun summaryTurns(record: HistoryRecord, correction: HistoryRecord?, rendered: String,
    aliases: Map<String, ParticipantAlias> = emptyMap()): List<SummaryTurn> {
    val version = correction ?: record
    fun bodyLines(body: String) = body.split('\n').map { it.replace('\r', ' ') }
    val originalLines = version.body.split('\n')
    val rawLines = originalLines.map { it.replace('\r', ' ') }
    val renderedLines = bodyLines(rendered)
    // The ledger can change names. Use it only when each line still matches the stored text.
    val lines = if (correction == null && aliases.isEmpty() &&
        rawLines.map { transcriptLine(it).text } == renderedLines.map { transcriptLine(it).text }
    ) renderedLines else rawLines
    fun statement(index: Int, text: String) = SummaryLine(text, ConversationPointSource(record.id, version.id, index),
        transcriptLine(originalLines[index]).text)
    fun turn(label: String, statements: List<SummaryLine>): SummaryTurn {
        val alias = statements.first().source?.lineIndex?.let(originalLines::getOrNull)
            ?.let(::numberedParticipant)?.let(aliases::get)?.name
        return SummaryTurn(record.start, alias ?: label, statements)
    }
    if (correction == null) {
        return readableTranscriptTurns(lines.joinToString("\n")).mapNotNull { turn ->
            val statements = turn.sourceLines.mapNotNull { index ->
                val text = transcriptLine(lines[index]).text
                text.takeIf(String::isNotBlank)?.let { statement(index, it) }
            }
            if (statements.isEmpty()) null else turn(turn.line.speaker, statements)
        }
    }

    // Corrections came to the model as paragraphs, without recognition-noise filtering.
    val turns = mutableListOf<SummaryTurn>()
    var statements = mutableListOf<SummaryLine>()
    var speaker = ""
    fun flush() {
        if (statements.isNotEmpty()) turns += turn(speaker, statements)
        statements = mutableListOf()
        speaker = ""
    }
    for ((index, raw) in lines.withIndex()) {
        if (raw.isBlank()) {
            flush()
            continue
        }
        val line = transcriptLine(raw)
        if (aliases.isNotEmpty() && line.speaker.isNotEmpty() && line.speaker != speaker) flush()
        if (statements.isEmpty()) speaker = line.speaker
        val text = if (line.speaker.isEmpty() || line.speaker == speaker) line.text else raw.trim()
        if (text.isNotBlank()) statements += statement(index, text)
    }
    flush()
    return turns
}

internal data class SummaryChunk(val index: Int, val text: String, val sources: Map<Int, ConversationPointSource?>,
    val spellingLines: Map<Int, SpellingLine> = emptyMap())
internal data class SummaryChunks(val chunks: List<SummaryChunk>, val total: Int, val omitted: Boolean, val pointLimit: Int) {
    fun pointSources(points: List<SummaryPoint>): List<List<ConversationPointSource>> {
        val sources = chunks.flatMap { it.sources.entries }.associate { it.toPair() }
        return points.map { point -> point.lines.mapNotNull(sources::get).distinct() }
    }
}

private val summarySentenceEnds = setOf("。", "！", "？", "!", "?", ".", "\n")
private const val lineDigits = SummaryContract.LINE_DIGITS
private val reservedDigits = Regex("[$lineDigits]")
// Transcript text must not look like numbering: a spoken "#42" would otherwise become the prefix of the next marker.
// Only a sign followed by digits can read as a prefix, so "C#" and "#release" reach the model unchanged.
private val numberSign = Regex("#(?=[ \\u3000]*[0-9])")
private fun escapeLineDigits(text: String) = numberSign.replace(reservedDigits.replace(text) { "(${lineDigits.indexOf(it.value)})" }, "＃")
private fun linePrefix(number: Int) = "#${number / 10}"
private fun String.characters() = codePointCount(0, length)

/** Cut an overlong utterance at a sentence end when one falls in the second half. */
private fun splitSummaryText(text: String, budget: Int): List<String> {
    if (text.characters() <= budget) return listOf(text)
    val points = text.codePoints().toArray().map { String(Character.toChars(it)) }
    val parts = mutableListOf<String>()
    var start = 0
    while (start < points.size) {
        var end = minOf(start + budget, points.size)
        if (end < points.size) {
            var i = end
            while (i > start + budget / 2) {
                if (points[i - 1] in summarySentenceEnds) { end = i; break }
                i--
            }
        }
        parts += points.subList(start, end).joinToString("")
        start = end
    }
    return parts
}

internal fun summarySpeechUnits(turns: List<SummaryTurn>): Int =
    turns.sumOf { turn -> turn.lines.sumOf { speechUnits(it.text) } }

/** Pack whole turns, numbering their utterances globally before selecting which chunks to send. */
internal fun summaryChunks(turns: List<SummaryTurn>, budget: Int = SummaryRules.TRANSCRIPT_CHARS): SummaryChunks {
    val clock = SimpleDateFormat("HH:mm", Locale.ROOT)
    val chunks = mutableListOf<SummaryChunk>()
    val rows = mutableListOf<String>()
    var size = 0
    var next = 1
    var sources = linkedMapOf<Int, ConversationPointSource?>()
    var spellings = linkedMapOf<Int, SpellingLine>()
    fun flush() {
        if (rows.isNotEmpty()) chunks += SummaryChunk(chunks.size + 1, rows.joinToString("\n"), sources, spellings)
        rows.clear()
        sources = linkedMapOf()
        spellings = linkedMapOf()
        size = 0
    }
    val markerRoom = turns.sumOf { turn -> turn.lines.sumOf { it.text.length } }.toString().length + 2
    fun leadingPrefix(number: Int) = if (number % 10 == 0) "" else linePrefix(number)
    for (turn in turns) {
        val header = escapeLineDigits(clock.format(Date(turn.at)) + turn.speaker)
        val label = header.substring(0, header.offsetByCodePoints(0, minOf(header.characters(), budget / 2)))
        val labelSize = label.characters()
        val row = StringBuilder()
        var rowSize = 0
        val rowSources = linkedMapOf<Int, ConversationPointSource?>()
        val rowSpellings = linkedMapOf<Int, SpellingLine>()
        fun append() {
            if (rowSources.isEmpty()) return
            val prefix = leadingPrefix(rowSources.keys.first())
            if (rows.isNotEmpty() && size + rowSize + labelSize + 1 > budget) flush()
            rows += label + (if (rows.isEmpty()) prefix else "") + row
            size += labelSize + rowSize + (if (rows.size == 1) prefix.length else 1)
            sources.putAll(rowSources)
            spellings.putAll(rowSpellings)
            row.clear()
            rowSize = 0
            rowSources.clear()
            rowSpellings.clear()
        }
        for (line in turn.lines) {
            val clean = escapeLineDigits(line.text)
            for (part in splitSummaryText(clean, maxOf(1, budget - labelSize - markerRoom))) {
                val number = next++
                val marked = (if (number % 10 == 0) linePrefix(number) else "") + lineDigits[number % 10] + part
                val length = marked.characters()
                if (rowSources.isNotEmpty() && labelSize + leadingPrefix(rowSources.keys.first()).length + rowSize + length > budget) append()
                row.append(marked)
                rowSize += length
                rowSources[number] = line.source
                line.source?.let { rowSpellings[number] = SpellingLine(it, line.originalText, part) }
            }
        }
        append()
    }
    flush()
    val total = chunks.size
    val cap = SummaryRules.MAX_CHUNKS
    val indexes = if (total <= cap) chunks.indices.toList() else List(cap) { i -> i * (total - 1) / (cap - 1) }
    val units = summarySpeechUnits(turns)
    val pointLimit = 2 + SummaryRules.POINT_LIMIT_THRESHOLDS.count { units >= it }
    return SummaryChunks(indexes.map(chunks::get), total, total > cap, pointLimit)
}

internal object SummaryPrompt {
    private const val SCHEMA_NOTE = "只输出一个 JSON 对象，必须符合下面的 JSON Schema：键名照抄，必填字段都要有，不加别的字段，枚举只能从给定值里选，遵守长度和条数上限。"
    private val chineseSchema by lazy { JSONObject(SummaryContract.SCHEMA_ZH) }
    private val englishSchema by lazy { JSONObject(SummaryContract.SCHEMA_EN) }
    fun schema(lang: AppLang) = if (lang == AppLang.ZH) chineseSchema else englishSchema

    fun system(lang: AppLang, spellings: Boolean = false): String = when (lang) {
        AppLang.ZH -> "${SummaryContract.SYSTEM_ZH}\n\n$SCHEMA_NOTE\n${if (spellings) SummaryContract.SPELLING_SCHEMA_ZH else SummaryContract.SCHEMA_ZH}"
        AppLang.EN -> "${SummaryContract.SYSTEM_EN}\n\nReturn one JSON object matching this JSON Schema. Include every required field, with no extra fields. Follow all length and item limits.\n${if (spellings) SummaryContract.SPELLING_SCHEMA_EN else SummaryContract.SCHEMA_EN}"
    }

    fun chunk(index: Int, total: Int, lang: AppLang): String {
        val pattern = if (lang == AppLang.ZH) SummaryContract.CHUNK_INSTRUCTION_ZH else SummaryContract.CHUNK_INSTRUCTION_EN
        return pattern.replace("{index}", index.toString()).replace("{total}", total.toString())
    }

    fun omission(lang: AppLang) = if (lang == AppLang.ZH) SummaryContract.OMISSION_NOTICE_ZH else SummaryContract.OMISSION_NOTICE_EN

    fun merge(lang: AppLang) = if (lang == AppLang.ZH) SummaryContract.MERGE_INSTRUCTION_ZH else SummaryContract.MERGE_INSTRUCTION_EN

    fun retry(reason: String, lang: AppLang): String {
        val template = if (lang == AppLang.ZH) SummaryContract.RETRY_INSTRUCTION_ZH else SummaryContract.RETRY_INSTRUCTION_EN
        return template.replace("{reason}", reason)
    }

    fun user(start: Long, end: Long, transcript: String, pointLimit: Int, lang: AppLang, terms: List<String> = emptyList(), spellings: Boolean = false): String {
        val clock = SimpleDateFormat("MM-dd HH:mm", Locale.ROOT)
        val label = if (lang == AppLang.ZH) "时间：" else "Time: "
        val pattern = if (lang == AppLang.ZH) SummaryContract.POINT_LIMIT_INSTRUCTION_ZH else SummaryContract.POINT_LIMIT_INSTRUCTION_EN
        val limit = pattern.replace("{limit}", pointLimit.toString())
        val instruction = if (lang == AppLang.ZH) SummaryContract.KNOWN_TERMS_INSTRUCTION_ZH else SummaryContract.KNOWN_TERMS_INSTRUCTION_EN
        val vocabulary = SummaryContract.knownTerms(instruction, terms)
        val spellingInstruction = if (!spellings || terms.isEmpty()) "" else "\n" +
            if (lang == AppLang.ZH) SummaryContract.NAME_SPELLINGS_INSTRUCTION_ZH else SummaryContract.NAME_SPELLINGS_INSTRUCTION_EN
        return "$label${clock.format(Date(start))}–${clock.format(Date(end))}\n$limit$spellingInstruction$vocabulary\n<data>\n$transcript\n</data>"
    }
}

internal data class SummaryPoint(val text: String, val lines: List<Int> = emptyList())
internal data class WrittenSummary(val title: String, val summary: String, val points: List<SummaryPoint>,
    val nameSpellings: List<NameSpellingProposal> = emptyList())

private fun modelJsonBody(content: String): String? {
    val text = content.replace(Regex("^\\s*<think>[\\s\\S]*?</think>\\s*"), "")
    val start = text.indexOf('{')
    val end = text.lastIndexOf('}')
    return if (start >= 0 && end > start) text.substring(start, end + 1) else null
}

/** The schema used in the prompt also supplies the parser's field and length limits. */
internal fun parseSummary(content: String, lang: AppLang = AppLang.ZH, allowed: Set<Int> = emptySet(),
    pointLimit: Int = Int.MAX_VALUE, spellings: Boolean = false): Pair<WrittenSummary?, String?> {
    fun why(zh: String, en: String) = null to if (lang == AppLang.ZH) zh else en
    val objectText = modelJsonBody(content) ?: return why("没有 JSON 对象", "No JSON object")
    val json = try { JSONObject(objectText) } catch (_: Exception) {
        return why("JSON 无法解析", "Invalid JSON")
    }
    val proposals = if (spellings) nameSpellingProposals(json.optJSONArray("name_spellings"), allowed) else emptyList()
    json.remove("name_spellings")
    val schema = SummaryPrompt.schema(lang)
    val props = schema.getJSONObject("properties")
    if (json.keys().asSequence().toSet() != props.keys().asSequence().toSet()) return why("JSON 字段不符", "Incorrect JSON fields")
    val titleMax = props.getJSONObject("title").getInt("maxLength")
    val summaryMax = props.getJSONObject("summary").getInt("maxLength")
    val pointsSchema = props.getJSONObject("points")
    val pointsMax = pointsSchema.getInt("maxItems")
    val pointSchema = pointsSchema.getJSONObject("items").getJSONObject("properties")
    val pointMax = pointSchema.getJSONObject("text").getInt("maxLength")
    val title = (json.opt("title") as? String)?.trim().orEmpty()
    val summary = (json.opt("summary") as? String)?.trim().orEmpty()
    val points = json.optJSONArray("points") ?: return why("points 必须是数组", "points must be an array")
    if (title.characters() !in 1..titleMax) return why("title 必须是 1–$titleMax 字", "title must be 1–$titleMax characters")
    if (summary.characters() !in 1..summaryMax) return why("summary 必须是 1–$summaryMax 字", "summary must be 1–$summaryMax characters")
    if (points.length() > pointsMax) return why("points 最多 $pointsMax 条", "points must have at most $pointsMax items")
    val list = (0 until points.length()).map {
        val point = points.opt(it)
        val pointText = when (point) {
            is String -> point
            is JSONObject -> point.opt("text") as? String
            else -> null
        }?.trim() ?: return why("要点文字必须是字符串", "Point text must be a string")
        if (pointText.characters() > pointMax) return why("每条 point 最多 $pointMax 字", "Each point must be at most $pointMax characters")
        val refs = (point as? JSONObject)?.optJSONArray("lines")
        val lines = if (refs == null) emptyList() else (0 until refs.length()).mapNotNull { index ->
            val number = (refs.opt(index) as? Number)?.toDouble() ?: return@mapNotNull null
            number.toInt().takeIf { it.toDouble() == number && it in allowed }
        }.distinct().take(SummaryRules.MAX_POINT_SOURCES)
        SummaryPoint(pointText, lines)
    }
    return WrittenSummary(title, summary, list.take(pointLimit).filter { it.text.isNotEmpty() }, proposals) to null
}

/** What the user filled in on the "AI 总结" page. */
internal data class SummaryModel(
    val base: String, val model: String, val key: String, val reasoningEffort: String? = null,
) {
    override fun toString() = "SummaryModel"
}

// Matches the wording in CollectorCore/RuntimeModels.swift (the phone has no thinking setting).
internal enum class SummaryError(val label: Int, val needsUser: Boolean = false) {
    AUTH(R.string.model_error_auth, needsUser = true),
    QUOTA(R.string.model_error_quota, needsUser = true),
    REJECTED(R.string.model_error_rejected, needsUser = true),
    CONFIG(R.string.model_error_config, needsUser = true),
    ADDRESS_FORMAT(R.string.summary_address_format, needsUser = true),
    ADDRESS_HTTPS(R.string.summary_address_https, needsUser = true),
    ADDRESS_COMPONENTS(R.string.summary_address_components, needsUser = true),
    TIMEOUT(R.string.model_error_timeout),
    NETWORK(R.string.model_error_network),
    RATE_LIMIT(R.string.model_error_rate_limit),
    SERVER(R.string.model_error_server),
    FORMAT(R.string.model_error_format),
    /** Only about one conversation: the worker skips it instead of recording a failure. */
    REFUSED(R.string.model_error_refused);

    fun reason(strings: UiStrings) = strings.text(label)
}

internal enum class SummaryFormatProblem {
    JSON, FORMAT, TRUNCATED;

    fun reason(lang: AppLang): String = when (this) {
        JSON -> if (lang == AppLang.ZH) SummaryContract.INVALID_JSON_ZH else SummaryContract.INVALID_JSON_EN
        FORMAT -> if (lang == AppLang.ZH) SummaryContract.INVALID_FORMAT_ZH else SummaryContract.INVALID_FORMAT_EN
        TRUNCATED -> if (lang == AppLang.ZH) SummaryContract.TRUNCATED_ZH else SummaryContract.TRUNCATED_EN
    }
}

internal class SummaryFailure(
    val error: SummaryError,
    val retryAfterMs: Long = 0,
    val format: SummaryFormatProblem = SummaryFormatProblem.FORMAT,
) : Exception(error.name) {
    val pausesRound: Boolean get() = error.needsUser || error == SummaryError.RATE_LIMIT || retryAfterMs > 0
}

internal const val SERVICE_PAUSE_MS = 15 * 60_000L

/** The provider can ask us to wait longer than the default, up to the same six hours as the hub. */
internal fun overloadDelay(header: String?, now: Long): Long {
    val value = header?.trim()?.takeIf { it.isNotEmpty() } ?: return SERVICE_PAUSE_MS
    val cap = 6 * 3_600_000L
    val delay = if (value.all { it in '0'..'9' }) {
        minOf(value.toLongOrNull() ?: Long.MAX_VALUE, cap / 1000) * 1000
    } else {
        runCatching { ZonedDateTime.parse(value, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli() - now }
            .getOrDefault(0L)
    }
    return delay.coerceIn(SERVICE_PAUSE_MS, cap)
}

/** A service is free to echo prompt text in any error field. */
internal fun summaryFailureLog(status: Int, reply: JSONObject?, hasTerms: Boolean): String {
    if (hasTerms) return "HTTP $status"
    val error = reply?.optJSONObject("error")
    val code = reply?.optJSONObject("base_resp")?.optInt("status_code", 0)?.takeIf { it != 0 }
    val parts = listOfNotNull("HTTP $status", error?.optString("type")?.takeIf(String::isNotBlank),
        error?.optString("code")?.takeIf(String::isNotBlank), code?.let { "base_resp $it" })
    return parts.joinToString(" ") { it.filter { c -> c.isLetterOrDigit() || c in "_.- " }.take(60) }
}

/** An OpenAI-compatible chat completions service: a cloud API, a relay, or a model server on this phone or the home network. */
internal class SummaryClient private constructor(private val model: SummaryModel, private val lang: AppLang, private val transport: Transport) {
    private data class Reply(val status: Int, val text: String, val retryAfter: String? = null)
    private fun interface Transport {
        fun post(url: String, headers: Map<String, String>, body: String): Reply
    }

    constructor(model: SummaryModel, lang: AppLang = AppLang.ZH) : this(model, lang, Transport { url, headers, body ->
        request(url, headers, body, 120_000, 15_000) {}
    })

    constructor(model: SummaryModel, lang: AppLang = AppLang.ZH, http: (String, Map<String, String>, String) -> Pair<Int, String>) :
        this(model, lang, Transport { url, headers, body ->
            val (status, text) = http(url, headers, body)
            Reply(status, text)
        })

    val endpoint: String = endpointOf(model.base)

    init { if (model.model.isBlank()) throw SummaryFailure(SummaryError.CONFIG) }

    fun summarize(start: Long, end: Long, input: SummaryChunks,
        onRetryPause: (SummaryFailure) -> Unit = { throw it }, terms: List<String> = emptyList(),
        beforeRequest: () -> Unit = {}): WrittenSummary {
        fun user(data: String, spellings: Boolean) = SummaryPrompt.user(start, end, data, input.pointLimit, lang, terms, spellings)
        val hasTerms = terms.isNotEmpty()
        if (input.total == 1 && !input.omitted) {
            val chunk = input.chunks.single()
            return summarizePrompt(user(chunk.text, hasTerms), chunk.sources.keys, input.pointLimit, hasTerms, beforeRequest, onRetryPause, spellings = hasTerms)
        }
        val notice = if (input.omitted) "\n${SummaryPrompt.omission(lang)}" else ""
        val candidates = input.chunks.map { (index, text, sources) ->
            val instruction = SummaryPrompt.chunk(index, input.total, lang)
            summarizePrompt("$instruction$notice\n${user(text, hasTerms)}", sources.keys, input.pointLimit, hasTerms, beforeRequest, spellings = hasTerms)
        }
        val data = JSONArray(candidates.map { candidate ->
            val points = JSONArray(candidate.points.map { JSONObject().put("text", it.text).put("lines", JSONArray(it.lines)) })
            JSONObject().put("title", candidate.title).put("summary", candidate.summary).put("points", points)
        })
        val allowed = candidates.flatMap { it.points.flatMap(SummaryPoint::lines) }.toSet()
        return summarizePrompt("${SummaryPrompt.merge(lang)}$notice\n${user(data.toString(), false)}",
            allowed, input.pointLimit, hasTerms, beforeRequest, onRetryPause)
            .copy(nameSpellings = candidates.flatMap(WrittenSummary::nameSpellings).take(SummaryRules.MAX_NAME_SPELLINGS))
    }

    private fun summarizePrompt(user: String, allowed: Set<Int>, pointLimit: Int, hasTerms: Boolean, beforeRequest: () -> Unit,
        onRetryPause: (SummaryFailure) -> Unit = { throw it }, spellings: Boolean = false): WrittenSummary {
        val system = SummaryPrompt.system(lang, spellings)
        fun request(prompt: String): Pair<WrittenSummary?, String?> {
            beforeRequest()
            val content = try {
                chat(system, prompt, hasTerms, summarizing = true)
            } catch (error: SummaryFailure) {
                if (error.error != SummaryError.FORMAT) throw error
                return null to error.format.reason(lang)
            }
            val (value, reason) = parseSummary(content, lang, allowed, pointLimit, spellings)
            return if (value == null) null to reason else checkSummaryOutput(value, lang)
        }
        val (first, why) = request(user)
        if (first != null && why == null) return first
        val retry = SummaryPrompt.retry(requireNotNull(why), lang)
        val (written, _) = try {
            request("$user\n\n$retry")
        } catch (error: SummaryFailure) {
            if (first == null || error.error == SummaryError.REFUSED) throw error
            if (error.pausesRound) onRetryPause(error)
            return first
        }
        return written ?: first ?: throw SummaryFailure(SummaryError.FORMAT)
    }

    fun test(onSuccess: () -> Unit = { PhoneSummarizer.clearBackoff() }) {
        chat(if (lang == AppLang.ZH) "只回复 ok。" else "Reply only with ok.", "ok")
        onSuccess()
    }

    private fun completeAskJson(system: String, prompt: String): JSONObject {
        val objectText = modelJsonBody(chat(system, prompt, hideErrorDetails = true, summarizing = true))
            ?: throw SummaryFailure(SummaryError.FORMAT, format = SummaryFormatProblem.JSON)
        return runCatching { JSONObject(objectText) }.getOrElse {
            throw SummaryFailure(SummaryError.FORMAT, format = SummaryFormatProblem.JSON)
        }
    }

    private fun chat(system: String, user: String, hideErrorDetails: Boolean = false, summarizing: Boolean = false): String {
        val body = JSONObject().put("model", model.model).put("messages", JSONArray()
            .put(JSONObject().put("role", "system").put("content", system))
            .put(JSONObject().put("role", "user").put("content", user)))
        if (summarizing) {
            model.reasoningEffort?.let { body.put("reasoning_effort", it) }
            applySummaryModelRule(body, model)
        }
        val headers = buildMap {
            put("Content-Type", "application/json")
            if (model.key.isNotBlank()) put("Authorization", "Bearer ${model.key.trim()}")
        }
        val (status, text, retryAfter) = try {
            transport.post(endpoint, headers, body.toString())
        } catch (_: SocketTimeoutException) {
            throw SummaryFailure(SummaryError.TIMEOUT)
        } catch (_: IOException) {
            throw SummaryFailure(SummaryError.NETWORK)
        }
        val reply = if (status == 529) null else runCatching { JSONObject(text) }.getOrNull()
        // MiniMax reports some errors with HTTP 200.
        val code = reply?.optJSONObject("base_resp")?.optInt("status_code", 0) ?: 0
        if (status != 200 || code != 0) {
            runCatching { android.util.Log.w("TacitSummary", summaryFailureLog(status, reply, hideErrorDetails)) }
        }
        if (refusedForContent(reply)) throw SummaryFailure(SummaryError.REFUSED)
        when {
            status == 529 -> throw SummaryFailure(SummaryError.SERVER, overloadDelay(retryAfter, System.currentTimeMillis()))
            status == 401 || status == 403 -> throw SummaryFailure(SummaryError.AUTH)
            status == 402 -> throw SummaryFailure(SummaryError.QUOTA)
            status == 408 -> throw SummaryFailure(SummaryError.TIMEOUT)
            status == 429 -> {
                val error = reply?.optJSONObject("error")
                if (error?.optString("code") in quotaCodes || error?.optString("type") in quotaCodes) {
                    throw SummaryFailure(SummaryError.QUOTA, 30 * 60_000L)
                }
                throw SummaryFailure(SummaryError.RATE_LIMIT, 30 * 60_000L)
            }
            status >= 500 -> throw SummaryFailure(SummaryError.SERVER)
            status != 200 -> throw SummaryFailure(SummaryError.REJECTED)
        }
        val json = reply ?: throw SummaryFailure(SummaryError.FORMAT, format = SummaryFormatProblem.JSON)
        if (json.has("error") || code != 0) {
            throw SummaryFailure(if (code == 1004 || code == 2049) SummaryError.AUTH else SummaryError.REJECTED)
        }
        val choice = json.optJSONArray("choices")?.optJSONObject(0) ?: throw SummaryFailure(SummaryError.FORMAT)
        val content = choice.optJSONObject("message")?.opt("content") as? String
        if (choice.optString("finish_reason") == "length") throw SummaryFailure(SummaryError.FORMAT, format = SummaryFormatProblem.TRUNCATED)
        if (choice.optString("finish_reason") != "stop" || content == null) throw SummaryFailure(SummaryError.FORMAT)
        return content
    }

    companion object {
        private val quotaCodes = setOf("insufficient_quota", "insufficient_balance", "quota_exceeded")

        /**
         * The service read the conversation and turned it down in its content review: MiniMax answers 422
         * "input new_sensitive (1026)" (or base_resp 1026/1027 with HTTP 200), OpenAI-style services content_filter.
         * The settings work, so this is about one conversation, not something the user has to fix.
         */
        internal fun refusedForContent(reply: JSONObject?): Boolean {
            reply ?: return false
            if (reply.optJSONObject("base_resp")?.optInt("status_code", 0) in setOf(1026, 1027)) return true
            val error = reply.optJSONObject("error")
            if (error != null && (error.optString("code") == "content_filter" || "new_sensitive" in error.optString("message"))) return true
            return reply.optJSONArray("choices")?.optJSONObject(0)?.optString("finish_reason") == "content_filter"
        }

        /** People often paste the full …/chat/completions URL. Plain HTTP only for this phone or the home network. */
        fun endpointOf(base: String): String {
            if (hasWorkspacePlaceholder(base)) throw SummaryFailure(SummaryError.ADDRESS_FORMAT)
            val trimmed = base.trim().trimEnd('/').removeSuffix("/chat/completions")
            val uri = try { URI(trimmed) } catch (_: java.net.URISyntaxException) {
                throw SummaryFailure(SummaryError.ADDRESS_FORMAT)
            }
            val host = uri.host ?: throw SummaryFailure(SummaryError.ADDRESS_FORMAT)
            if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) {
                throw SummaryFailure(SummaryError.ADDRESS_COMPONENTS)
            }
            if (uri.port != -1 && uri.port !in 1..65535) throw SummaryFailure(SummaryError.ADDRESS_FORMAT)
            when (uri.scheme) {
                "https" -> Unit
                "http" -> if (!localHost(host)) throw SummaryFailure(SummaryError.ADDRESS_HTTPS)
                else -> throw SummaryFailure(SummaryError.ADDRESS_FORMAT)
            }
            return "$trimmed/chat/completions"
        }

        private fun localHost(host: String): Boolean {
            if (host == "localhost" || host.endsWith(".local")) return true
            if (!host.matches(Regex("[0-9.]+|\\[?[0-9a-fA-F:]+]?"))) return false
            val address = try { InetAddress.getByName(host.trim('[', ']')) } catch (_: Exception) { return false }
            return address.isLoopbackAddress || address.isSiteLocalAddress || address.isLinkLocalAddress
        }

        suspend fun testConnection(model: SummaryModel, lang: AppLang) =
            cancellableRequest(model, lang, 45_000) { test() }

        suspend fun askJson(model: SummaryModel, lang: AppLang, system: String, prompt: String, timeout: Int) =
            cancellableRequest(model, lang, timeout) { completeAskJson(system, prompt) }

        private suspend fun <T : Any> cancellableRequest(
            model: SummaryModel, lang: AppLang, timeout: Int, complete: SummaryClient.() -> T,
        ): T = withTimeoutOrNull(timeout.toLong()) {
            suspendCancellableCoroutine { continuation ->
                Dispatchers.IO.dispatch(continuation.context, Runnable {
                    if (!continuation.isActive) return@Runnable
                    try {
                        val client = SummaryClient(model, lang, Transport { url, headers, body ->
                            request(url, headers, body, timeout, 15_000) { connection ->
                                continuation.invokeOnCancellation {
                                    Dispatchers.IO.dispatch(continuation.context, Runnable { connection.disconnect() })
                                }
                                if (!continuation.isActive) throw kotlinx.coroutines.CancellationException()
                            }
                        })
                        continuation.resume(client.complete())
                    } catch (error: Exception) {
                        continuation.resumeWithException(error)
                    }
                })
            }
        } ?: throw SummaryFailure(SummaryError.TIMEOUT)

        fun getModels(url: String, key: String): Pair<Int, String> =
            request(url, mapOf("Authorization" to "Bearer $key"), null, 5_000, 5_000) {}.let { it.status to it.text }

        private fun request(url: String, headers: Map<String, String>, body: String?, timeout: Int, connectTimeout: Int,
            onConnection: (HttpURLConnection) -> Unit): Reply {
            val connection = URI(url).toURL().openConnection() as HttpURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.useCaches = false
                connection.connectTimeout = connectTimeout
                connection.readTimeout = timeout
                onConnection(connection)
                headers.forEach(connection::setRequestProperty)
                if (body != null) {
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    val bytes = body.toByteArray()
                    connection.setFixedLengthStreamingMode(bytes.size)
                    connection.outputStream.use { it.write(bytes) }
                }
                val status = connection.responseCode
                // An overloaded server may never finish sending its error page.
                if (body != null && status == 529) return Reply(status, "", connection.getHeaderField("Retry-After"))
                val stream = if (status in 200..299) connection.inputStream else connection.errorStream
                val text = stream?.use { input ->
                    val out = java.io.ByteArrayOutputStream(); val buffer = ByteArray(8192)
                    while (true) {
                        val n = input.read(buffer); if (n < 0) break
                        if (out.size() + n > 1_048_576) throw SummaryFailure(SummaryError.FORMAT)
                        out.write(buffer, 0, n)
                    }
                    out.toString(Charsets.UTF_8.name())
                }.orEmpty()
                return Reply(status, text)
            } finally { connection.disconnect() }
        }
    }
}
