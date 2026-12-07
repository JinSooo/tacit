package top.jinso.tacit.summary

import org.json.JSONArray
import top.jinso.tacit.core.Secrets
import java.security.MessageDigest
import java.text.Collator
import java.text.Normalizer
import java.util.Locale

private const val MAX_TERMS = 40
private const val MAX_CHARS = 400
private const val RECENT_MS = 30 * 86_400_000L
private val termShape = Regex("""[\p{L}\p{N}][\p{L}\p{M}\p{N} ._’'+&-]*""")
private val letter = Regex("""\p{L}""")
private val numberedSpeaker = Regex("""(?:对方|speaker) *\p{N}+""", RegexOption.IGNORE_CASE)
private val common = setOf("项目", "测试", "仓库", "示例", "对方", "其他人", "未知说话人", "我",
    "project", "test", "repo", "repository", "example", "other", "others", "me")

private fun String.characters() = codePointCount(0, length)
private fun termShapeAllowed(name: String): Boolean = name.characters() in 2..32 &&
    name.split(' ').count(String::isNotEmpty) <= 4 && termShape.matches(name) && letter.containsMatchIn(name)

internal fun decodeSummaryKnownTerms(value: JSONArray?): List<String>? {
    if (value == null || value.length() > MAX_TERMS) return null
    val terms = List(value.length()) { index -> value.opt(index) as? String ?: return null }
    return terms.takeIf { it.all(::termShapeAllowed) && it.sumOf(String::characters) <= MAX_CHARS }
}

internal fun summaryKnownTermsHash(terms: List<String>): String = if (terms.isEmpty()) "" else
    MessageDigest.getInstance("SHA-256").digest(terms.joinToString("\n").toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }

/** A legacy confirmed name must still have a public, non-excluded recording on this phone. */
internal fun localSummaryKnownTerms(evidence: Map<String, Set<String>>, recordTimes: Map<String, Long>, now: Long): List<String> {
    val collator = Collator.getInstance(Locale.forLanguageTag("zh-Hans-u-co-pinyin"))
    val spelling = Comparator<String> { a, b -> collator.compare(a, b).takeIf { it != 0 } ?: a.compareTo(b) }
    val names = evidence.mapNotNull { (raw, ids) ->
        val name = Normalizer.normalize(raw.trim(), Normalizer.Form.NFC)
        val at = ids.mapNotNull(recordTimes::get).filter { it <= now }.maxOrNull() ?: return@mapNotNull null
        if (!termShapeAllowed(name) || numberedSpeaker.matches(name) || name.lowercase(Locale.ROOT) in common ||
            Secrets.redact(name).text != name) return@mapNotNull null
        name to (at >= now - RECENT_MS)
    }.groupBy { it.first.lowercase(Locale.ROOT) }.values.map { variants ->
        variants.minWith(compareBy(spelling) { it.first }).first to variants.any { it.second }
    }.sortedWith(compareByDescending<Pair<String, Boolean>> { it.second }.thenBy(spelling) { it.first })
    var remaining = MAX_CHARS
    return names.take(MAX_TERMS).takeWhile { (name) ->
        remaining -= name.characters()
        remaining >= 0
    }.map { it.first }
}
