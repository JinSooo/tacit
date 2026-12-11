package top.jinso.tacit.ask

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.summary.SummaryError
import top.jinso.tacit.summary.SummaryFailure
import java.time.LocalDate
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

internal typealias AskModel = suspend (system: String, prompt: String, timeout: Int) -> JSONObject

/** One query plan, one answer, and at most one additional lookup. All inputs are scoped to this phone. */
internal suspend fun askPhone(
    question: String, history: List<AskTurn>, language: AppLang, now: ZonedDateTime, model: AskModel,
    search: suspend (AskQuery) -> List<AskEvidence>, stillReadable: suspend (List<AskEvidence>) -> Boolean,
): AskReply {
    val p = AskContract.prompts(language)
    val today = p.getString("today")
        .replace("\${date}", now.toLocalDate().toString())
        .replace("\${weekday}", p.getJSONArray("weekdays").getString(now.dayOfWeek.value % 7))
        .replace("\${offset}", now.format(DateTimeFormatter.ofPattern("xxx")))
    val historyBlock = history.takeLast(AskContract.maxHistory).takeIf { it.isNotEmpty() }?.joinToString(
        separator = "\n", prefix = "${p.getString("history")}\n", postfix = "\n\n",
    ) { "Q: ${it.question}\nA: ${it.answer}" }.orEmpty()
    val opening = "$today\n\n$historyBlock${p.getString("question")}$question"
    suspend fun complete(kind: String, prompt: String, schema: JSONObject, timeout: Int): JSONObject {
        currentCoroutineContext().ensureActive()
        val lines = p.getJSONArray(kind)
        val system = (0 until lines.length()).joinToString("\n", transform = lines::getString)
        return model("$system\n$schema", Secrets.redact(prompt).text, timeout)
    }

    val plan = complete("planSystem", opening, AskContract.planSchema, AskContract.planTimeout)
    val queries = normalizedPhoneQueries(plan.optJSONArray("queries") ?: throw SummaryFailure(SummaryError.FORMAT)).toMutableList()
    val evidence = linkedMapOf<String, AskEvidence>()
    suspend fun lookup(newQueries: List<AskQuery>) {
        for (query in newQueries) for (item in search(query).take(AskContract.perQuery)) {
            if (evidence.size == AskContract.maxEvidence) return
            evidence.putIfAbsent(item.recordId, item.copy(n = evidence.size + 1))
        }
    }
    lookup(queries)
    val dateRange = plan.optJSONObject("date_range")
    val dates = dateRange?.let { normalizePhoneQuery(AskQuery("", it.optString("from"), it.optString("to"), null)) }
    if (dates != null && dates.from != null && dates.to != null) lookup(listOf(dates))

    repeat(2) { round ->
        val current = evidence.values.toList()
        if (round == 1 && current.isEmpty()) return AskReply(queries = queries)
        if (!stillReadable(current)) throw AskEvidenceChanged()
        val checkedQueries = JSONArray(queries.map(AskQuery::json))
        val numbered = current.joinToString("\n\n") {
            "[${it.n}] ${it.start.atZone(now.zone).format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))} · ${it.source} · ${it.title}\n${it.quote}"
        }
        val prompt = listOf(opening, "", p.getString("queried"), checkedQueries.toString(), "",
            p.getString("evidence"), numbered.ifEmpty { p.getString("noEvidence") }, "",
            p.getString(if (round == 0) "moreAllowed" else "finalRound")).joinToString("\n")
        val output = complete("answerSystem", prompt, AskContract.answerSchema, AskContract.answerTimeout)
        if (!stillReadable(current)) throw AskEvidenceChanged()
        val status = output.optString("status")
        if (status !in setOf("answer", "need_more")) throw SummaryFailure(SummaryError.FORMAT)
        if (round == 0 && status == "need_more") {
            val more = normalizedPhoneQueries(output.optJSONArray("queries") ?: JSONArray())
                .filter { query -> queries.none { it.lookupKey() == query.lookupKey() } }
            if (more.isNotEmpty()) {
                queries += more
                lookup(more)
                return@repeat
            }
        }
        val sentences = output.optJSONArray("sentences") ?: throw SummaryFailure(SummaryError.FORMAT)
        val bounded = JSONArray(sentences.askObjects().take(AskContract.maxSentences)
            .filter { (it.opt("text") as? String)?.let { s -> s.codePointCount(0, s.length) <= AskContract.maxSentenceLength } == true })
        val answer = checkAskAnswer(bounded, current.map(AskEvidence::n))
        return AskReply(answer, current.filter { it.n in answer.cited }, queries)
    }
    error("Ask's last round must return an answer")
}

internal class AskEvidenceChanged : Exception()

private fun AskQuery.lookupKey() = copy(keywords = keywords.lowercase())

private fun normalizedPhoneQueries(raw: JSONArray): List<AskQuery> =
    raw.askObjects().take(AskContract.maxQueries).mapNotNull {
        runCatching { AskQuery.read(it) }.getOrNull()?.let(::normalizePhoneQuery)
    }.distinctBy(AskQuery::lookupKey)

private fun normalizePhoneQuery(query: AskQuery): AskQuery? {
    val keywords = clipAskText(AskContract.oneLine(query.keywords), AskContract.maxKeywordLength)
    fun date(day: String?): String? = day?.takeIf {
        it.length == 10 && runCatching { LocalDate.parse(it) }.isSuccess
    }
    val from = date(query.from)
    val to = date(query.to)
    // Other sources cannot match this phone's conversation index.
    if (query.source != null && query.source != Sources.AUDIO) return null
    if (keywords.isEmpty() && from == null && to == null && query.source == null) return null
    return if (from != null && to != null && from > to) AskQuery(keywords, to, from, query.source)
        else AskQuery(keywords, from, to, query.source)
}
