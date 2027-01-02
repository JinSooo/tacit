package top.jinso.tacit.core

import java.util.Base64
import kotlin.math.ln

object Secrets {
    data class Result(val text: String, val count: Int)
    private val patterns = listOf(
        Regex("-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\\s\\S]*?(?:-----END \\1-----|\\z)"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))(?:AKIA|ASIA)[A-Z0-9]{16}(?!(?-i:[A-Za-z0-9_]))"),
        Regex("tacit_mcp_[A-Za-z0-9_-]{16,}"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))(?:gh[pors]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?!(?-i:[A-Za-z0-9_]))"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))sk-ant-[A-Za-z0-9_-]{16,}"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))sk-(?!ant-)[A-Za-z0-9_-]{16,}"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))xox[a-z]-[A-Za-z0-9-]{10,}"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))[sr]k_(?:live|test)_[A-Za-z0-9]{16,}"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))AIza[0-9A-Za-z_-]{35}"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))glpat-[A-Za-z0-9_-]{20,}"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))hf_[A-Za-z0-9]{30,}(?!(?-i:[A-Za-z0-9_]))"),
        Regex("(?<!(?-i:[A-Za-z0-9_]))eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{8,}(?!(?-i:[A-Za-z0-9_]))"),
    )
    private val basicHeader = Regex("""((?<!(?-i:[A-Za-z0-9_]))(?:Proxy-)?Authorization:[ \t]*Basic[ \t]+)[A-Za-z0-9+/]+=*""", RegexOption.IGNORE_CASE)
    private val bareBasic = Regex("""((?<!(?-i:[A-Za-z0-9_]))Basic[ \t]+)([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])""")
    private val mapKey = Regex("""([?&](?:amp;)?tk=)[a-f0-9]{32}(?![a-f0-9])""", RegexOption.IGNORE_CASE)
    private val singleUrlCredential = Regex("""((?<!(?-i:[A-Za-z0-9_]))(?:https?|wss?|socks(?:4a?|5h?)?)://)[^\s/@:?#]+@(?=[^\s/@?#])""", RegexOption.IGNORE_CASE)
    private val accountPassword = Regex(
        """((?:账号|帐号|账户|用户名|(?<!(?-i:[A-Za-z0-9_]))(?:username|account))[ \t]*(?:[/／][ \t]*)?(?:密码|口令|password|passwd|pwd)[ \t]*(?:是|为)?[ \t]*[:：=][ \t\r\n]*)([^\s/／:：=]{1,128}(?:[ \t]*[/／][ \t]*|[ \t]+|\r?\n[ \t]*))([A-Za-z0-9_+/.=~%!@#$^&*?:-]{1,128})""",
        RegexOption.IGNORE_CASE,
    )
    private val labeledPassword = Regex(
        """((?:(?<!(?-i:[A-Za-z0-9_]))(?:password|passwd|pwd)(?!(?-i:[A-Za-z0-9_]))|密码|口令)["']?[ \t]*([:：=]|[为是][:：]?|\r?\n)[ \t]*)(["']?)([A-Za-z0-9_+/.=~%!@#$^&*?:-]{4,128})(?=([㐀-鿿]?))\3""",
        RegexOption.IGNORE_CASE,
    )
    private val loginLine = Regex(
        """([(<"']?https?\\?[ \t\r\n]*:[ \t\r\n]*//[^\s]+[ \t\r\n]+)((?!https?://)[^\s㐀-鿿]{1,64})([ \t\r\n]+)((?!https?://)[A-Za-z0-9_+/.=~%!@#$^&*?:-]{8,128})""",
        RegexOption.IGNORE_CASE,
    )
    private val wrappedLoginUrl = Regex("""(?:\([\s\S]+\)|<[\s\S]+>|"[\s\S]+"|'[\s\S]+')[ \t\r\n]+""")
    private val listMarker = Regex("""(?:[-*+•]|[0-9]{1,9}[.)])""")
    private val standaloneValue = Regex("""(^|\n)([ \t]*)([^\s\n]+)([ \t]*)(?=\r?\n|$)""")
    private val credentialContext = Regex("""账号|帐号|用户名|密码|口令|(?<!(?-i:[A-Za-z0-9_]))(?:password|login|sign in)(?!(?-i:[A-Za-z0-9_]))""", RegexOption.IGNORE_CASE)
    private val digits = Regex("[0-9]+")
    private val characterClasses = listOf(Regex("[a-z]"), Regex("[A-Z]"), Regex("[0-9]"), Regex("[^A-Za-z0-9]"))
    private val printableAscii = Regex("""[\x21-\x7e]+""")
    private val standaloneExclusions = listOf(
        Regex("""^(?:[a-z][a-z0-9+.-]*://|www\.)""", RegexOption.IGNORE_CASE),
        Regex("""^[^@]+@[^@]+\.[^@]+$"""),
        Regex("""^(?:[a-z]:[\\/]|[\\/]|~[\\/]|\.\.?[\\/])""", RegexOption.IGNORE_CASE),
        Regex("""^[^\\/:*?"<>|]+(?:[\\/][^\\/:*?"<>|]+)+$"""),
        Regex("""^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$""", RegexOption.IGNORE_CASE),
        Regex("""\.[A-Za-z][A-Za-z0-9]{0,5}$"""),
        Regex("""^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$"""),
        Regex("""^(?:[A-Za-z]+|[0-9]+)$"""),
    )

    private fun classes(value: String): Int = characterClasses.count { it.containsMatchIn(value) }

    private fun isBasicCredential(value: String): Boolean {
        if (value.length % 4 != 0) return false
        val decoded = try {
            Base64.getDecoder().decode(value).toString(Charsets.UTF_8)
        } catch (_: IllegalArgumentException) {
            return false
        }
        return ':' in decoded && decoded.none { it < '\u0020' || it == '\u007f' || it == '\ufffd' }
    }

    private val plainEnglishWord = Regex("[A-Z]?[a-z]+(?:-[a-z]+)*\\.?")

    fun redact(input: String): Result {
        var count = 0; var text = input
        fun token(): String { count++; return "[已脱敏]" }
        text = basicHeader.replace(text) { it.groupValues[1] + token() }
        // 一个密钥紧贴着另一个时，前一个遮掉后后一个才露出边界；重复到不再变化。
        while (true) {
            val before = text
            for (pattern in patterns) text = pattern.replace(text) { token() }
            if (text == before) break
        }
        // 只有一个普通英文单词（the token responsibilities）是叙述，不是凭据。
        text = Regex("((?<!(?-i:[A-Za-z0-9_]))(?:Bearer|Token)\\s+)[A-Za-z0-9._~+/-]{16,}=*", RegexOption.IGNORE_CASE).replace(text) {
            if (plainEnglishWord.matches(it.value.substring(it.groupValues[1].length))) it.value else it.groupValues[1] + token()
        }
        text = bareBasic.replace(text) {
            if (isBasicCredential(it.groupValues[2])) it.groupValues[1] + token() else it.value
        }
        text = mapKey.replace(text) { it.groupValues[1] + token() }
        text = Regex("((?<!(?-i:[A-Za-z0-9_]))[a-z][a-z0-9+.-]*://[^\\s/@:]+:)([^\\s/@]+)(@)", RegexOption.IGNORE_CASE).replace(text) { it.groupValues[1] + token() + "@" }
        text = singleUrlCredential.replace(text) { it.groupValues[1] + token() + "@" }
        text = Regex("([\"']?(?:password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|secret|client_secret)[\"']?\\s*[:=]\\s*)([\"']?)([A-Za-z0-9_+/.=~%!@#$^&*?:-]{16,})\\2", RegexOption.IGNORE_CASE).replace(text) {
            val value = it.groupValues[3]
            val entropy = value.groupingBy { c -> c }.eachCount().values.sumOf { n -> val p = n.toDouble() / value.length; -p * ln(p) / ln(2.0) }
            if (classes(value) >= 2 && entropy >= 3.5) it.groupValues[1] + it.groupValues[2] + token() + it.groupValues[2] else it.value
        }
        text = accountPassword.replace(text) { it.groupValues[1] + token() }
        text = labeledPassword.replace(text) {
            val (_, label, separator, quote, value) = it.groupValues
            if (it.groupValues[5].isNotEmpty() && (separator == "是" || separator == "为")) return@replace it.value
            if (classes(value) >= 2 || digits.matches(value)) label + quote + token() + quote else it.value
        }
        text = loginLine.replace(text) {
            val (_, url, user, space, value) = it.groupValues
            if (wrappedLoginUrl.matches(url) || listMarker.matches(user)) return@replace it.value
            if (classes(value) >= 3) url + user + space + token() else it.value
        }
        val context = text
        text = standaloneValue.replace(context) {
            val (_, line, indent, value, suffix) = it.groupValues
            val start = (it.range.first - 300).coerceAtLeast(0)
            val end = (it.range.last + 101).coerceAtMost(context.length)
            if (value.length in 8..64 && printableAscii.matches(value) && classes(value) >= 3 &&
                standaloneExclusions.none { pattern -> pattern.containsMatchIn(value) } &&
                credentialContext.containsMatchIn(context.substring(start, end))
            ) {
                line + indent + token() + suffix
            } else it.value
        }
        return Result(text, count)
    }
}
