package top.jinso.tacit.ask

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.i18n.AppLang
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

internal object AskContract {
    private val contract = JSONObject(ASK_CONTRACT_JSON)
    private val rules = contract.getJSONObject("rules")
    val statistics = contract.getJSONObject("statistics")
    val planSchema = contract.getJSONObject("planSchema")
    val answerSchema = contract.getJSONObject("answerSchema")
    private val querySchema = planSchema.getJSONObject("properties").getJSONObject("queries")
    val maxQueries = querySchema.getInt("maxItems")
    val maxKeywordLength = querySchema.getJSONObject("items").getJSONObject("properties")
        .getJSONObject("keywords").getInt("maxLength")
    private val sentenceSchema = answerSchema.getJSONObject("properties").getJSONObject("sentences")
    val maxSentences = sentenceSchema.getInt("maxItems")
    private val sentenceFields = sentenceSchema.getJSONObject("items").getJSONObject("properties")
    val maxSentenceLength = sentenceFields.getJSONObject("text").getInt("maxLength")
    val maxCitations = sentenceFields.getJSONObject("cites").getInt("maxItems")
    val perQuery = rules.getInt("perQuery")
    val maxLookupPages = rules.getInt("maxLookupPages")
    val maxEvidence = rules.getInt("maxEvidence")
    val quoteChars = rules.getInt("quoteChars")
    val maxQuestion = rules.getInt("maxQuestion")
    val maxAnswer = rules.getInt("maxAnswer")
    val maxHistory = rules.getInt("maxHistory")
    val planTimeout = rules.getInt("planTimeoutMs")
    val answerTimeout = rules.getInt("answerTimeoutMs")
    private val whitespace = Regex(rules.getString("lineWhitespace"))
    fun guard(name: String) = Regex(rules.getJSONObject("guards").getString(name), RegexOption.IGNORE_CASE)

    fun oneLine(text: String) = whitespace.replace(text, " ").trim(' ')

    /** Keep original UTF-16 offsets, including folded whitespace. Reject overlapping repeats too. */
    fun citationRange(body: String, quote: String): IntRange? {
        val text = oneLine(quote.removePrefix("…").removeSuffix("…"))
        if (text.isEmpty()) return null
        val pattern = Regex(text.split(' ').joinToString(whitespace.pattern) { Regex.escape(it) })
        val first = pattern.find(body)?.range ?: return null
        return first.takeIf { pattern.find(body, first.first + 1) == null }
    }
    fun prompts(lang: AppLang) = contract.getJSONObject("prompts").getJSONObject(lang.code)
}

internal data class AskQuery(val keywords: String, val from: String?, val to: String?, val source: String?) {
    fun json(): JSONObject = JSONObject().put("keywords", keywords)
        .put("from", from ?: JSONObject.NULL).put("to", to ?: JSONObject.NULL).put("source", source ?: JSONObject.NULL)

    companion object {
        fun read(json: JSONObject) =
            AskQuery(json.getString("keywords"), json.optionalString("from"), json.optionalString("to"), json.optionalString("source"))
    }
}

/** Local-only evidence dependencies, not part of model prompts or the wire contract. */
internal data class AskInputVersion(val recordId: String, val versionId: String, val participantRevision: String? = null) {
    fun current(revisions: Map<String, String>, aliases: Map<String, List<String>>) =
        revisions[recordId] == versionId &&
            (participantRevision == null || participantRevision in aliases[recordId].orEmpty())
}

internal data class AskEvidence(
    val n: Int, val recordId: String, val versionId: String, val source: String, val start: Instant,
    val title: String, val quote: String, val endMillis: Long? = null,
    val participantRevision: String? = null, val statisticInputs: List<AskInputVersion>? = null,
    // Coordinates for the phone reader only. Neither field goes into a prompt or onto the wire.
    val localOffset: Int? = null, val participantLine: Int? = null,
) {
    fun inputVersion() = AskInputVersion(recordId, versionId, participantRevision)
}

internal data class AskSentence(val text: String, val cites: List<Int>) {
    fun json(): JSONObject = JSONObject().put("text", text).put("cites", JSONArray(cites))
}

internal data class CheckedAskAnswer(val sentences: List<AskSentence>, val cited: List<Int>) {
    val status get() = if (sentences.isEmpty()) "not_found" else "answered"
    fun sentencesJson() = JSONArray(sentences.map(AskSentence::json))
}

/** Only this answer's evidence numbers count. Keep their first occurrence in each sentence. */
private fun checkCitations(raw: JSONArray, evidenceNumbers: List<Int>): CheckedAskAnswer {
    val known = evidenceNumbers.toSet()
    val sentences = raw.askObjects().mapNotNull { sentence ->
        val numbers = sentence.optJSONArray("cites")
        val cites = (0 until (numbers?.length() ?: 0)).mapNotNull citation@{ index ->
            val number = numbers?.opt(index) as? Number ?: return@citation null
            val n = number.toInt()
            n.takeIf { number.toDouble() == n.toDouble() && n in known }
        }.distinct().take(AskContract.maxCitations)
        val line = AskContract.oneLine((sentence.opt("text") as? String).orEmpty())
        AskSentence(line, cites).takeIf { line.isNotEmpty() && cites.isNotEmpty() }
    }
    val cited = sentences.flatMap(AskSentence::cites).toSet()
    return CheckedAskAnswer(sentences, evidenceNumbers.filter { it in cited })
}

private val speechMarker = AskContract.guard("speechMarker")
private val calendar = AskContract.guard("calendar")
private val quantityQuestion = AskContract.guard("quantityQuestion")
private val quantity = AskContract.guard("quantity")
private val counts = AskContract.guard("count")
private val whole = AskContract.guard("whole")
private val change = AskContract.guard("change")
private val negative = AskContract.guard("negative")
private val sensitive = AskContract.guard("sensitive")
private val intro = AskContract.guard("intro")
private val trailing = AskContract.guard("trailing")

private fun states(quote: String, claim: String): Boolean {
    val source = quote.replace(trailing, "")
    val text = claim.replace(trailing, "")
    if (text.isEmpty() || !source.endsWith(text)) return false
    if (source == text) return true
    val prefix = source.dropLast(text.length)
    return intro.containsMatchIn(prefix) && !negative.containsMatchIn(prefix)
}

/** Applies only to local model output. The computer already checked against its full set of passages. */
internal fun checkAskAnswer(
    raw: JSONArray, evidence: List<AskEvidence>, queries: List<AskQuery>, question: String, language: AppLang, partial: Boolean,
    quoteOnlyThrough: Int = 0,
): CheckedAskAnswer {
    val known = evidence.associateBy(AskEvidence::n)
    val lines = checkCitations(raw, known.keys.toList()).sentences
    val p = AskContract.prompts(language)
    val sample = known.keys.take(AskContract.maxCitations)
    val wording = (listOf(question) + lines.map(AskSentence::text)).map { it.replace(calendar, " ") }
    val aggregate = wording.any(counts::containsMatchIn)
    val total = aggregate || wording.any(quantityQuestion::containsMatchIn)
    val extremes = wording.any(whole::containsMatchIn)
    val keywords = queries.flatMap { it.keywords.split(' ') }.filter(String::isNotEmpty)
    val quoted = mutableSetOf<Int>()
    val sentences = mutableListOf<AskSentence>()
    fun statedAmount(line: AskSentence) = line.cites.any { n ->
        val quote = known.getValue(n).quote
        ((!aggregate && evidence.size == 1) || counts.containsMatchIn(quote)) && states(quote, line.text) &&
            quantity.containsMatchIn(line.text.replace(speechMarker, "").replace(calendar, " "))
    }
    if (sample.isNotEmpty() && total && (partial || lines.isEmpty() || !lines.all(::statedAmount))) {
        val count = evidence.distinctBy(AskEvidence::recordId).size
        sentences += AskSentence(p.getString("recordCount").replace("{count}", count.toString()), sample)
    } else if (sample.isNotEmpty() && partial && extremes) {
        sentences += AskSentence(p.getString("incomplete"), sample)
    } else for (line in lines) {
        val refs = line.cites.map(known::getValue)
        val newer = evidence.filter { item ->
            change.containsMatchIn(item.quote) && item.n !in line.cites && refs.any { old ->
                item.versionId == old.versionId || (item.start > old.start && keywords.any { word ->
                    old.quote.contains(word, ignoreCase = true) && item.quote.contains(word, ignoreCase = true)
                })
            }
        }.maxByOrNull(AskEvidence::start)
        val risky = sensitive.containsMatchIn(question) || (listOf(line.text) + refs.map { it.quote.replace(speechMarker, "") }).any {
            sensitive.containsMatchIn(it) || negative.containsMatchIn(it) || change.containsMatchIn(it)
        }
        if (newer == null && refs.none { it.n <= quoteOnlyThrough } &&
            (!risky || (refs.size == 1 && states(refs.single().quote, line.text)))) {
            sentences += line
            continue
        }
        for (item in listOfNotNull(newer) + refs) {
            if (!quoted.add(item.n)) continue
            val text = if (item.quote.isNotEmpty()) p.getString("quoted").replace("{quote}", item.quote) else p.getString("uncertain")
            sentences += AskSentence(text, listOf(item.n))
        }
    }
    val bounded = sentences.take(AskContract.maxSentences)
    val cited = bounded.flatMap(AskSentence::cites).toSet()
    return CheckedAskAnswer(bounded, known.keys.filter { it in cited })
}

internal data class AskReply(
    val answer: CheckedAskAnswer = CheckedAskAnswer(emptyList(), emptyList()),
    val evidence: List<AskEvidence> = emptyList(),
    val queries: List<AskQuery> = emptyList(),
    val error: String? = null,
    val until: Instant? = null,
) {
    companion object {
        fun read(json: JSONObject): AskReply {
            val status = json.getString("status")
            val queries = json.getJSONArray("queries").askObjects().map(AskQuery::read)
            if (status == "error") return AskReply(queries = queries, error = json.getString("error"),
                until = json.optionalString("until")?.let(Instant::parse))
            if (status == "not_found") return AskReply(queries = queries)
            require(status == "answered")
            val evidence = json.getJSONArray("evidence").askObjects().map {
                AskEvidence(it.getInt("n"), it.getString("record_id"), it.getString("version_id"),
                    it.getString("source"), Instant.parse(it.getString("t_start")),
                    it.getString("title"), it.getString("quote"))
            }
            val answer = checkCitations(json.getJSONArray("sentences"), evidence.map(AskEvidence::n))
            return AskReply(answer, evidence.filter { it.n in answer.cited }, queries)
        }
    }
}

internal data class AskTurn(val question: String, val answer: String) {
    fun json(): JSONObject = JSONObject().put("question", question).put("answer", answer)
}

internal sealed interface AskScope {
    data object Phone : AskScope
    data class Computer(val destination: SyncDestination) : AskScope
}

internal data class AskHistoryEntry(val turn: AskTurn, val evidence: List<AskEvidence>)

internal class AskSession {
    private var scope: AskScope? = null
    private var turns = emptyList<AskHistoryEntry>()

    private fun entries(forScope: AskScope) = turns.takeIf { scope == forScope }.orEmpty()

    fun history(forScope: AskScope): List<AskTurn> = entries(forScope).map(AskHistoryEntry::turn)
    fun phoneHistory() = entries(AskScope.Phone)

    fun remember(forScope: AskScope, question: String, reply: AskReply) {
        val text = reply.answer.sentences.joinToString("\n", transform = AskSentence::text)
        val turn = AskTurn(question, clipAskText(text, AskContract.maxAnswer))
        turns = (entries(forScope) + AskHistoryEntry(turn, reply.evidence)).takeLast(AskContract.maxHistory)
        scope = forScope
    }

    fun clearComputerHistory() {
        if (scope is AskScope.Computer) clear()
    }

    fun clear() {
        scope = null
        turns = emptyList()
    }
}

internal fun JSONObject?.askViewer(): SyncDestination? =
    if (this?.optString("role") in setOf("view", "admin")) liveDestination() else null

internal fun showAskButton(viewer: SyncDestination?, phoneModel: Boolean) = viewer != null || phoneModel

internal fun validAskQuestion(question: String) =
    question.isNotBlank() && question.codePointCount(0, question.length) <= AskContract.maxQuestion &&
        question.none { it.code in 0..8 || it.code in 11..12 || it.code in 14..31 || it.code == 127 }

internal typealias AskSender = suspend (String, JSONObject) -> JSONObject

internal suspend fun askComputer(question: String, history: List<AskTurn>, language: AppLang, zone: ZoneId, send: AskSender): AskReply {
    val body = JSONObject().put("question", question).put("language", language.code)
        .put("history", JSONArray(history.takeLast(AskContract.maxHistory).map(AskTurn::json)))
        .put("scope", JSONObject().put("time_zone", if (zone == ZoneOffset.UTC) "UTC" else zone.id))
    return AskReply.read(send("ask", body))
}

internal fun JSONArray.askObjects(): List<JSONObject> = (0 until length()).mapNotNull(::optJSONObject)

internal fun clipAskText(text: String, max: Int): String =
    if (text.codePointCount(0, text.length) > max) text.substring(0, text.offsetByCodePoints(0, max)) else text
