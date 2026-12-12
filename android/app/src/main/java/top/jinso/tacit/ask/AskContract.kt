package top.jinso.tacit.ask

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.i18n.AppLang
import java.time.Instant

internal object AskContract {
    private val contract = JSONObject(ASK_CONTRACT_JSON)
    private val rules = contract.getJSONObject("rules")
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

    fun oneLine(text: String) = whitespace.replace(text, " ").trim(' ')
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

internal data class AskEvidence(
    val n: Int, val recordId: String, val versionId: String, val source: String, val start: Instant,
    val title: String, val quote: String,
)

internal data class AskSentence(val text: String, val cites: List<Int>) {
    fun json(): JSONObject = JSONObject().put("text", text).put("cites", JSONArray(cites))
}

internal data class CheckedAskAnswer(val sentences: List<AskSentence>, val cited: List<Int>) {
    val status get() = if (sentences.isEmpty()) "not_found" else "answered"
    fun sentencesJson() = JSONArray(sentences.map(AskSentence::json))
}

/** Only this answer's evidence numbers count. Keep their first occurrence in each sentence. */
internal fun checkAskAnswer(raw: JSONArray, evidenceNumbers: List<Int>): CheckedAskAnswer {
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
            val answer = checkAskAnswer(json.getJSONArray("sentences"), evidence.map(AskEvidence::n))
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

internal suspend fun askComputer(question: String, history: List<AskTurn>, language: AppLang, send: AskSender): AskReply {
    val body = JSONObject().put("question", question).put("language", language.code)
        .put("history", JSONArray(history.takeLast(AskContract.maxHistory).map(AskTurn::json)))
    return AskReply.read(send("ask", body))
}

internal fun JSONArray.askObjects(): List<JSONObject> = (0 until length()).mapNotNull(::optJSONObject)

internal fun clipAskText(text: String, max: Int): String =
    if (text.codePointCount(0, text.length) > max) text.substring(0, text.offsetByCodePoints(0, max)) else text
