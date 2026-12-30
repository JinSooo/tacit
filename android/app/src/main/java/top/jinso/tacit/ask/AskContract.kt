package top.jinso.tacit.ask

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.sync.DeviceStatus
import java.text.Normalizer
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

private val pair = AskContract.guard("pair")
internal val askTopic = AskContract.guard("topic")
private val proposal = AskContract.guard("proposal")
private val decision = AskContract.guard("decision")
private val heading = AskContract.guard("heading")
private val namedTopic = AskContract.guard("namedTopic")
private val clause = AskContract.guard("clause")
private val valueClause = AskContract.guard("valueClause")
private val direction = AskContract.guard("direction")
private val valuePrefix = AskContract.guard("valuePrefix")
private val asksReason = AskContract.guard("asksReason")
private val shortValue = AskContract.guard("shortValue")
private val bareValue = AskContract.guard("bareValue")
private val quoteMarks = Regex("""[「」『』“”"‘’']""")
private val latinWords = Regex("[a-z]+")
private val spaces = Regex(" +")
private val all = AskContract.guard("all")
private val recordScope = AskContract.guard("recordScope")
private val generic = AskContract.guard("generic")
private val protectedPair = AskContract.guard("protectedCompound")

private fun AskEvidence.preliminary() = proposal.containsMatchIn(quote) && !decision.containsMatchIn(quote)
private fun AskEvidence.content() = quote.replace(speechMarker, "").trim().lowercase()

private fun separated(word: String, text: String): Boolean {
    if (!pair.matches(word) || protectedPair.containsMatchIn(word) || generic.matches(word)) return false
    val index = text.indexOf(word[0])
    return index >= 0 && word[1] in text.drop(index + 1).take(9)
}

/** The heading is shared by a whole project. Match the particular matter even in the same version. */
private fun sameMatter(old: AskEvidence, other: AskEvidence, keywords: List<String>, wording: String): Boolean {
    val a = old.content()
    val b = other.content()
    val prefix = heading.find(a)
    val title = prefix?.groupValues?.get(1)
    if (title != null && title in keywords && title !in b) return false
    val offset = if (prefix != null && b.startsWith(prefix.value)) prefix.value.length else 0
    val left = a.drop(offset)
    val right = b.drop(offset)
    return keywords.any { word ->
        if (offset > 0 && word in left && separated(word, wording) && separated(word, right)) return@any true
        if (word !in wording || word !in left || word !in right) return@any false
        if (offset == 0 && a.startsWith(word) && b.startsWith(word)) {
            val next = a.drop(word.length).take(2)
            listOf(a, b).any {
                val tail = it.drop(word.length).trim()
                val beforeChange = change.find(tail)?.let { match -> tail.take(match.range.first) }
                decision.find(tail)?.range?.first == 0 || beforeChange == "" || beforeChange == "已" || beforeChange == "已经"
            } || next.trim().length == 2 && b.drop(word.length).startsWith(next)
        } else true
    }
}

private val questionTerm = AskContract.guard("contentWord")
private val compoundWord = AskContract.guard("compound")

/** As in the hub: keep the half of a draft compound that the question does not already supply. */
private fun draftTerm(words: List<String>, question: String): String? {
    for (word in words) {
        if (!compoundWord.matches(word) || word in question || protectedPair.containsMatchIn(word)) continue
        val prefix = word.take(2)
        val suffix = word.drop(2)
        val half = if (prefix in question && suffix !in question) suffix else prefix
        if (!generic.matches(half)) return half
    }
    return null
}

/** As in the hub: “全部” copied with its neighbours describes the cited passage, not search coverage. */
private fun quotedWhole(part: String, refs: List<AskEvidence>): Boolean {
    val match = whole.find(part) ?: return false
    val start = match.range.first
    val end = match.range.last + 1
    val before = part.substring(maxOf(0, start - 2), end)
    val after = part.substring(start, minOf(part.length, end + 2))
    return refs.any { before in it.quote && after in it.quote }
}

/** A total word such as “合计” copied with a neighbor from the cited quote is the source's
 *  wording, not a count of records. Every such word in the line must be copied. */
private fun copiedCount(text: String, refs: List<AskEvidence>): Boolean {
    val found = counts.findAll(text).toList()
    val quotes = refs.map { it.quote.lowercase() }
    return found.isNotEmpty() && found.all { match ->
        val start = match.range.first
        val end = match.range.last + 1
        listOf(text.substring(maxOf(0, start - 2), end), text.substring(start, minOf(text.length, end + 2)))
            .filter { it.length > match.value.length }
            .any { context -> quotes.any { context.lowercase() in it } }
    }
}

/** Use one available second-round slot. Keep the exact same date and source filters. */
internal fun decisionLookup(
    question: String, language: AppLang, queries: List<AskQuery>, evidence: List<AskEvidence>, raw: JSONArray,
): AskQuery? {
    val cited = checkCitations(raw, evidence.map(AskEvidence::n)).cited
    val refs = if (cited.isEmpty()) evidence else evidence.filter { it.n in cited }
    if (refs.isEmpty()) return null
    // Keep every subject and filter when checking an apparently settled date.
    for (query in queries) {
        val terms = query.keywords.split(' ')
        val keep = terms.filterNot { it == "日期" || it.equals("date", ignoreCase = true) }
        if (keep.size == terms.size) continue
        val retry = query.copy(keywords = keep.joinToString(" "))
        if (subjectTerms(retry).none { it in question.lowercase() }) continue
        if (refs.none { ref -> terms.all { it.lowercase() in ref.content() } }) continue
        if (queries.none { it.keywords.equals(retry.keywords, ignoreCase = true) && it.copy(keywords = retry.keywords) == retry }) return retry
    }
    if (!refs.all(AskEvidence::preliminary)) return null
    val draft = refs.first().content()
    val title = heading.find(draft)?.groupValues?.get(1).orEmpty()
    val project = title.takeUnless(proposal::containsMatchIn).orEmpty()
    val wording = question.lowercase()
    fun tried(words: String) = queries.any { it.keywords.equals(words, ignoreCase = true) }
    var fallback: AskQuery? = null
    for (query in queries) {
        val words = query.keywords.split(' ').filter { it.isNotEmpty() && it.lowercase() in draft && !proposal.containsMatchIn(it) }
        if (words.isEmpty()) continue
        val shared = words.filter { (it.lowercase() in wording || it.lowercase() in project) && !generic.matches(it) }
        val subject = shared.firstOrNull { it.lowercase() in title && it.length >= 2 }
        val split = words.firstOrNull { it !in wording && separated(it, wording) && it !in title }
        if (subject != null && split != null) {
            val keywords = "$subject ${split[0]} ${split[1]}"
            if (!tried(keywords) && keywords.length <= AskContract.maxKeywordLength) return query.copy(keywords = keywords)
        }
        var keywords = shared.ifEmpty { words }.joinToString(" ")
        val headingOnly = keywords.lowercase() in project
        val term = if (headingOnly) draftTerm(words, wording) else null
        if (term != null && !tried("$keywords $term") && "$keywords $term".length <= AskContract.maxKeywordLength) {
            return query.copy(keywords = "$keywords $term")
        }
        if (headingOnly || tried(keywords)) keywords += " " + AskContract.prompts(language).getString("decisionKeyword")
        if (keywords.length > AskContract.maxKeywordLength || tried(keywords)) continue
        if (!headingOnly) return query.copy(keywords = keywords)
        if (fallback == null) fallback = query.copy(keywords = keywords)
    }
    return fallback
}

private fun subjectTerms(query: AskQuery) = query.keywords.lowercase().split(' ').filter {
    it.length >= 2 && !generic.matches(it) && !change.containsMatchIn(it) && !proposal.containsMatchIn(it)
}

/** As in the hub, try the specific name in the sole status update. Keep the
 * follow-up's filters and only trade away already known, unrequested wording. */
internal fun progressLookup(question: String, queries: List<AskQuery>, evidence: List<AskEvidence>, more: MutableList<AskQuery>) {
    if (!all.containsMatchIn(question) || !whole.containsMatchIn(question) || evidence.size != 1 || more.isEmpty()) return
    val quote = evidence.single().content()
    val subjects = queries.flatMap(::subjectTerms).filter { it in question }
    for ((index, query) in more.withIndex()) {
        val words = query.keywords.split(' ')
        val name = words.first()
        if (words.size < 2 || !askTopic.matches(name) || !quote.startsWith(name) ||
            subjects.none { name.length >= it.length + 2 && name.endsWith(it) }) continue
        if ((queries + more).any { it.keywords == name }) continue
        val exact = query.copy(keywords = name)
        if (more.size < AskContract.maxQueries) more += exact
        else if (words.drop(1).all { change.matches(it) && it in quote && it !in question }) more[index] = exact
        else continue
        return
    }
}

private fun states(quote: String, claim: String): Boolean {
    val source = quote.replace(trailing, "")
    val text = claim.replace(trailing, "")
    if (text.isEmpty() || !source.endsWith(text)) return false
    if (source == text) return true
    val prefix = source.dropLast(text.length)
    return intro.containsMatchIn(prefix) && !negative.containsMatchIn(prefix) && !proposal.containsMatchIn(prefix)
}

/** Keep the shared short-value check local to each sentence's citations, as in Hub. */
private fun unsupportedValue(claim: String, quotes: List<String>, question: String): Boolean {
    val places = direction.findAll(claim).map { it.value }.toSet()
    if (places.isNotEmpty()) {
        val cited = quotes.flatMap { text -> direction.findAll(text).map { it.value } }.toSet()
        if (cited.size != 1 || !cited.containsAll(places)) return true
    }
    fun split(s: String) = Normalizer.normalize(s, Normalizer.Form.NFKC).lowercase().replace(quoteMarks, "")
        .split(valueClause).map { it.trim() }.filter { it.isNotEmpty() }
    fun words(s: String) = s.replace(latinWords, " $0 ").replace(spaces, " ")
    val parts = split(claim)
    val sources = quotes.flatMap(::split).map(::words)
    return parts.any { part ->
        val prefix = valuePrefix.find(part)
        val value = if (prefix != null) part.drop(prefix.value.length).removeSuffix("的") else part
        val check = if (prefix != null) shortValue.matches(value)
            else parts.size == 1 && !asksReason.containsMatchIn(question) && bareValue.matches(value)
        if (!check) return@any false
        val key = words(value)
        val sameField = if (prefix != null && prefix.groupValues[1].trim().length >= 2) {
            sources.filter { words(prefix.value) in it }
        } else emptyList()
        sameField.ifEmpty { sources }.none { source ->
            key in source || askTopic.matches(value) && (2..value.length - 2).any { i ->
                value.take(i) in source && value.drop(i) in source
            }
        }
    }
}

/** Applies only to local model output. The computer already checked against its full set of passages. */
internal fun checkAskAnswer(
    raw: JSONArray, evidence: List<AskEvidence>, queries: List<AskQuery>, question: String, language: AppLang, partial: Boolean,
    quoteOnlyThrough: Int = 0,
): CheckedAskAnswer {
    val known = evidence.associateBy(AskEvidence::n)
    val lines = checkCitations(raw, known.keys.toList()).sentences.toMutableList()
    val p = AskContract.prompts(language)
    val request = question.replace(calendar, " ")
    val termGroups = queries.map(::subjectTerms)
    val keywords = termGroups.flatten()
    // An invalid citation is not an abstention. A shared heading alone is insufficient.
    if (raw.length() == 0 && evidence.size == 1 && evidence.single().preliminary()) {
        val item = evidence.single()
        val draft = item.content()
        val title = heading.find(draft)?.groupValues?.get(1)
        val body = if (title != null && title in keywords) draft.drop(title.length + 1) else draft
        if (keywords.any { it in body && it in question.lowercase() }) lines += AskSentence(item.quote, listOf(item.n))
    }
    val quoted = mutableSetOf<Int>()
    val sentences = mutableListOf<AskSentence>()
    // A shared heading does not establish that the record answers the specific question.
    val lowerRequest = request.lowercase()
    val names = queries.map { it.keywords.lowercase() }.distinct().filter {
        namedTopic.matches(it) && it in keywords && it in lowerRequest
    }
    fun namedHeading(text: String) = heading.find(text)?.groupValues?.get(1)?.trim()?.takeIf {
        namedTopic.matches(it) && !generic.matches(it)
    }
    val requested = namedHeading(lowerRequest) ?: names.singleOrNull()
    fun headerOnly(item: AskEvidence, claim: String): Boolean {
        val source = item.content()
        val prefix = heading.find(source) ?: return false
        val title = requested ?: namedHeading(source) ?: return false
        if (title !in keywords || title !in lowerRequest || keywords.none { it !in title && it in lowerRequest }) return false
        val body = source.drop(prefix.value.length).replace(title, " ")
        if (states(source, claim) || states(body, claim)) return false
        val matchesQuery = termGroups.any { group ->
            val detail = group.filterNot { it in title }
            detail.isNotEmpty() && detail.all { it in body }
        }
        if (matchesQuery) return false
        val words = questionTerm.findAll(body).map { it.groupValues[1] }.toSet()
        return questionTerm.findAll(lowerRequest + " " + claim.replace(decision, " ")).none {
            val word = it.groupValues[1]
            (word.length >= 4 || word.first() !in 'a'..'z') && word !in title && !generic.matches(word) && word in words
        }
    }
    val onlyDrafts = lines.all { line -> line.cites.all { known.getValue(it).preliminary() } }
    for (line in lines) {
        val refs = line.cites.map(known::getValue)
        val claim = line.text.lowercase()
        val uncertain = refs.filter { headerOnly(it, claim) }
        val wording = (question + " " + line.text).lowercase()
        fun related(item: AskEvidence) = refs.any { sameMatter(it, item, keywords, wording) }
        val newer = evidence.filter { item ->
            item.n !in line.cites && refs.any { old ->
                (change.containsMatchIn(item.quote) || old.preliminary() && decision.containsMatchIn(item.quote)) &&
                    (item.versionId == old.versionId || item.start > old.start) && sameMatter(old, item, keywords, wording)
            }
        }.maxByOrNull(AskEvidence::start)

        // A copied instruction can contain “全部” without claiming complete search coverage.
        val text = line.text.replace(calendar, " ")
        val direct = refs.size == 1 && states(refs.single().quote, line.text)
        val aggregate = counts.containsMatchIn(request) || !direct && counts.containsMatchIn(text) && !copiedCount(text, refs)
        val total = aggregate || quantityQuestion.containsMatchIn(request) || !direct && quantityQuestion.containsMatchIn(text)
        val extremes = whole.containsMatchIn(request) || text.split(clause).any { part ->
            whole.containsMatchIn(part) && (recordScope.containsMatchIn(part) || whole.containsMatchIn(all.replaceFirst(part, "")) ||
                !quotedWhole(part.trim(), refs))
        }
        val first = refs.first()
        val singleDecision = evidence.size == 1 || decision.containsMatchIn(first.quote) && !first.preliminary() &&
            evidence.all { it == first || it.preliminary() && it.start < first.start && related(it) }
        val amount = direct && ((!aggregate && singleDecision) || counts.containsMatchIn(first.quote)) &&
            quantity.containsMatchIn(line.text.replace(speechMarker, "").replace(calendar, " "))
        val warnCount = total && (partial || !amount) && (aggregate || newer == null && !onlyDrafts)
        fun showQuote(item: AskEvidence) {
            if (!quoted.add(item.n)) return
            val quote = if (item.quote.isNotEmpty()) p.getString("quoted").replace("{quote}", item.quote) else p.getString("uncertain")
            val prefix = when {
                item in uncertain -> p.getString("relevance")
                onlyDrafts && (newer == null || newer.preliminary()) && quoted.size == 1 -> p.getString("preliminary")
                else -> ""
            }
            sentences += AskSentence(prefix + quote, listOf(item.n))
        }
        if (warnCount || partial && extremes) {
            // Each related row counts toward a total; for a single amount list only rows that state one.
            val amountOnly = warnCount && !aggregate
            val matches = evidence.filter { item ->
                refs.any { it.recordId == item.recordId || it.quote == item.quote } || related(item) &&
                    (!amountOnly || quantity.containsMatchIn(item.quote.replace(speechMarker, "").replace(calendar, " ")))
            }
            val warning = when {
                aggregate -> p.getString("recordCount").replace("{count}", evidence.distinctBy(AskEvidence::recordId).size.toString())
                partial -> p.getString("incomplete")
                else -> null
            }?.takeUnless { warning -> sentences.any { it.text == warning } }
            // Reserve room for the caveat. Quote in evidence order, but cite the affected line first on the caveat.
            val slots = AskContract.maxSentences - sentences.size
            var remaining = minOf(AskContract.maxCitations, slots - if (warning != null) 1 else 0)
            val shown = quoted.mapTo(mutableSetOf()) { known.getValue(it).quote }
            for (item in matches) {
                if (remaining <= 0) break
                if (!shown.add(item.quote)) continue
                showQuote(item)
                remaining--
            }
            if (warning != null) {
                val cites = (line.cites + matches.map(AskEvidence::n)).distinct().take(AskContract.maxCitations)
                sentences += AskSentence(warning, cites)
            }
            continue
        }
        val quotes = refs.map(AskEvidence::content)
        fun supported(word: String) = word in claim && quotes.any { word in it }
        val rewrittenOnly = request.isNotBlank() && keywords.any(::supported) &&
            questionTerm.findAll(lowerRequest).none { supported(it.groupValues[1]) }
        val details = questionTerm.findAll(claim).map { it.groupValues[1] }
            .filter { (it.length >= 4 || it.first() !in 'a'..'z') && it !in lowerRequest }.toSet()
        val unrelated = details.size >= 3 && quotes.any { it.isNotEmpty() } && details.none(::supported)
        val partialTopic = askTopic.matches(request) && request in claim && quotes.none { request in it }
        val risky = partialTopic || rewrittenOnly || unrelated || sensitive.containsMatchIn(question) ||
            (listOf(line.text) + refs.map { it.quote.replace(speechMarker, "") }).any {
                sensitive.containsMatchIn(it) || negative.containsMatchIn(it) || change.containsMatchIn(it) || proposal.containsMatchIn(it)
            } || !direct && unsupportedValue(claim, quotes, request)
        if (newer == null && !onlyDrafts && uncertain.isEmpty() && refs.none { it.n <= quoteOnlyThrough } && (!risky || direct)) {
            sentences += line
            continue
        }
        for (item in listOfNotNull(newer) + refs) showQuote(item)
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
    val scoped = JSONObject(body.toString())
        .put("scope", JSONObject().put("time_zone", if (zone == ZoneOffset.UTC) "UTC" else zone.id))
    val reply = try {
        send("ask", scoped)
    } catch (error: DeviceStatus) {
        // Mac 0.17.0 and earlier reject the unregistered scope field with 400 before reading the question.
        // Ask again without it; such a Mac reads dates in its own time zone. Only a time zone may be dropped:
        // retrying without a filter would widen what an older Mac reads.
        val onlyTimeZone = scoped.getJSONObject("scope").keys().asSequence().toSet() == setOf("time_zone")
        if (error.status != 400 || !onlyTimeZone) throw error
        send("ask", body)
    }
    return AskReply.read(reply)
}

internal fun JSONArray.askObjects(): List<JSONObject> = (0 until length()).mapNotNull(::optJSONObject)

internal fun clipAskText(text: String, max: Int): String =
    if (text.codePointCount(0, text.length) > max) text.substring(0, text.offsetByCodePoints(0, max)) else text
