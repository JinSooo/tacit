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
    search: suspend (AskQuery) -> Iterable<AskEvidence>, stillReadable: suspend (List<AskEvidence>) -> Boolean,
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
    val evidence = mutableListOf<AskEvidence>()
    var partial = false
    suspend fun lookup(newQueries: List<AskQuery>, followUp: Boolean = false) {
        val previous = evidence.size
        val groups = newQueries.map { query ->
            val before = evidence.size
            for (item in search(query)) {
                if (evidence.any { it.versionId == item.versionId && it.quote == item.quote }) continue
                if (evidence.size - before >= AskContract.perQuery) {
                    partial = true
                    break
                }
                if (item.quote.startsWith("…") || item.quote.endsWith("…")) partial = true
                evidence.add(item.copy(n = evidence.size + 1))
            }
            evidence.drop(before)
        }
        if (evidence.size <= AskContract.maxEvidence) return
        partial = true
        // Only displace earlier passages for an actual follow-up. Give each new query a turn.
        val room = if (followUp) minOf(evidence.size - previous, AskContract.perQuery) else 0
        val keep = minOf(previous, AskContract.maxEvidence - room)
        evidence.subList(keep, evidence.size).clear()
        for (i in 0 until AskContract.perQuery) for (group in groups) {
            if (evidence.size == AskContract.maxEvidence) return
            group.getOrNull(i)?.let { evidence.add(it.copy(n = evidence.size + 1)) }
        }
    }
    lookup(queries)
    val dateRange = plan.optJSONObject("date_range")
    val dates = dateRange?.let { normalizePhoneQuery(AskQuery("", it.optString("from"), it.optString("to"), null)) }
    if (dates != null && dates.from != null && dates.to != null) lookup(listOf(dates))
    var recovered = false
    var quoteOnlyThrough = 0
    suspend fun recoverIfEmpty(usedSlots: Int) {
        if (recovered || usedSlots >= AskContract.maxQueries || dates != null || evidence.isNotEmpty() || partial) return
        val retry = shorterLookup(question, queries) ?: return
        recovered = true
        queries += retry
        lookup(listOf(retry))
        // Later exact matches are appended after this initial group.
        quoteOnlyThrough = evidence.size
    }
    recoverIfEmpty(queries.size)

    repeat(2) { round ->
        val current = evidence.toList()
        if (round == 1 && current.isEmpty()) return AskReply(queries = queries)
        if (!stillReadable(current)) throw AskEvidenceChanged()
        val checkedQueries = JSONArray(queries.map(AskQuery::json))
        val numbered = current.joinToString("\n\n") {
            "[${it.n}] ${it.start.atZone(now.zone).format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))} · ${it.source} · ${it.title}\n${it.quote}"
        }
        val prompt = listOfNotNull(opening, "", p.getString("queried"), checkedQueries.toString(), "",
            p.getString("verify"), p.getString("partial").takeIf { partial },
            p.getString("evidence"), numbered.ifEmpty { p.getString("noEvidence") }, "",
            p.getString(if (round == 0) "moreAllowed" else "finalRound")).joinToString("\n")
        val output = complete("answerSystem", prompt, AskContract.answerSchema, AskContract.answerTimeout)
        if (!stillReadable(current)) throw AskEvidenceChanged()
        val status = output.optString("status")
        if (status !in setOf("answer", "need_more")) throw SummaryFailure(SummaryError.FORMAT)
        if (round == 0) {
            val more = if (status == "need_more") normalizedPhoneQueries(output.optJSONArray("queries") ?: JSONArray())
                .filter { query -> queries.none { it.lookupKey() == query.lookupKey() } }.toMutableList()
                else mutableListOf()
            val requested = more.isNotEmpty()
            val retry = if (more.size < AskContract.maxQueries)
                decisionLookup(question, language, queries, current, output.optJSONArray("sentences") ?: JSONArray()) else null
            if (retry != null) {
                if (more.none { it.lookupKey() == retry.lookupKey() }) more += retry
            } else progressLookup(question, queries, current, more)
            if (more.isNotEmpty()) {
                queries += more
                lookup(more, followUp = true)
                if (requested || evidence != current) {
                    recoverIfEmpty(more.size)
                    return@repeat
                }
                if (!stillReadable(current)) throw AskEvidenceChanged()
            }
        }
        val sentences = output.optJSONArray("sentences") ?: throw SummaryFailure(SummaryError.FORMAT)
        val bounded = JSONArray(sentences.askObjects().take(AskContract.maxSentences)
            .filter { (it.opt("text") as? String)?.let { s -> s.codePointCount(0, s.length) <= AskContract.maxSentenceLength } == true })
        val answer = checkAskAnswer(bounded, current, queries, question, language, partial, quoteOnlyThrough)
        return AskReply(answer, current.filter { it.n in answer.cited }, queries)
    }
    error("Ask's last round must return an answer")
}

internal class AskEvidenceChanged : Exception()

private val compound = AskContract.guard("compound")
private val protectedCompound = AskContract.guard("protectedCompound")

/** As in the hub, keep the user's topic and all filters. Only shorten a model-supplied compound. */
private fun shorterLookup(question: String, queries: List<AskQuery>): AskQuery? {
    val first = queries.firstOrNull() ?: return null
    if (queries.any { it.source != first.source || it.from != first.from || it.to != first.to }) return null
    for (query in queries) {
        val words = query.keywords.split(' ')
        if (words.size !in 2..3 || words.none { askTopic.matches(it) && it in question }) continue
        for ((index, word) in words.withIndex()) {
            if (!compound.matches(word) || word in question || protectedCompound.containsMatchIn(word)) continue
            val prefix = word.take(2)
            val suffix = word.takeLast(2)
            val short = if (suffix in question && prefix !in question) suffix else prefix
            if (words.indices.any { it != index && short in words[it] }) continue
            val keywords = words.toMutableList().apply { set(index, short) }.joinToString(" ")
            if (queries.none { it.keywords == keywords }) return query.copy(keywords = keywords)
        }
    }
    return null
}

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
