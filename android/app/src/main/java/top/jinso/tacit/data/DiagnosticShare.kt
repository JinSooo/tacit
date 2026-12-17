package top.jinso.tacit.data

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

internal const val DIAGNOSTIC_ISSUE_HOST = "github.com"
internal const val DIAGNOSTIC_ISSUE_PATH = "/JinSooo/tacit/issues/new"
internal const val DIAGNOSTIC_ISSUE_BASE = "https://$DIAGNOSTIC_ISSUE_HOST$DIAGNOSTIC_ISSUE_PATH"
internal const val DIAGNOSTIC_ISSUE_LIMIT = 1_800
/** Same default window as the Mac report: the 15 minutes leading up to the failure. */
internal const val DIAGNOSTIC_REPORT_WINDOW_MS = 15 * 60 * 1_000L

internal enum class DiagnosticCategory(private val en: String, private val zh: String) {
    ORIGINALS("Shared originals could not be read", "共享原文读取失败"),
    RECORDING_READ("Microphone read failed", "麦克风读取失败"),
    SYNC("Sync failed", "同步失败");

    fun title(chinese: Boolean) = if (chinese) zh else en
}

internal enum class DiagnosticRecovery(private val en: String, private val zh: String) {
    RECOVERED("Recovered", "已恢复"), UNRESOLVED("Unresolved", "尚未恢复"), UNKNOWN("Unknown", "未知");

    fun text(chinese: Boolean) = if (chinese) zh else en
}

internal data class DiagnosticShare(val title: String, val body: String, val encodedQuery: String?) {
    val text get() = "$title\n\n$body"

    companion object {
        private val dayAndClock = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.US)
        private val clock = DateTimeFormatter.ofPattern("HH:mm", Locale.US)
        private val versionPattern = Regex("[0-9]{1,5}(\\.[0-9]{1,5}){0,3}")
        private val versionPrefix = Regex("^[0-9]{1,5}(\\.[0-9]{1,5}){0,3}(?=$|[-+ ])")

        /** [at] is when the reported failure was seen: now for a live error row, the event time for a past one. */
        fun make(
            category: DiagnosticCategory, appVersion: String?, systemVersion: String?, snapshot: RecentOperationsSnapshot,
            recovery: DiagnosticRecovery, chinese: Boolean, at: Long = snapshot.now,
            zone: ZoneId = ZoneId.systemDefault(),
        ): DiagnosticShare {
            val unknown = DiagnosticRecovery.UNKNOWN.text(chinese)
            val version = appVersion?.takeIf(versionPattern::matches) ?: unknown
            // Android can append a vendor suffix to RELEASE; only the numeric portion is reportable.
            val system = systemVersion?.let { versionPrefix.find(it)?.value } ?: unknown
            val start = maxOf(at - DIAGNOSTIC_REPORT_WINDOW_MS, snapshot.from)
            // The reader checks this against the clock they were looking at, so it is their local time.
            val began = Instant.ofEpochMilli(start).atZone(zone)
            val ended = Instant.ofEpochMilli(at).atZone(zone)
            val from = dayAndClock.format(began)
            val to = (if (began.toLocalDate() == ended.toLocalDate()) clock else dayAndClock).format(ended)
            // Only the latest missing moment is kept, so a gap at or after the window start may fall inside it.
            val incomplete = snapshot.incomplete && (snapshot.gapAt ?: Long.MAX_VALUE) >= start
            val essential = if (chinese) listOf("Tacit $version，Android $system", "恢复状态：${recovery.text(true)}")
                else listOf("Tacit $version, Android $system", "Recovery: ${recovery.text(false)}")
            val details = if (chinese) listOf("时间范围：$from 至 $to",
                if (incomplete) "证据缺口：本机仅有部分近期操作，原因待确认。"
                else "证据缺口：本机只确认了界面状态与近期操作，原因待确认。")
            else listOf("Time range: $from to $to",
                if (incomplete) "Evidence gap: Some recent local actions are unavailable. Cause unknown."
                else "Evidence gap: Local UI state and recent actions only. Cause unknown.")
            val buttons = snapshot.events.asSequence().filter { it.at in start..at }
                .mapNotNull { it.observation as? DiagnosticButton }
                .filterNot { it.isReport }.take(8).map { "- ${it.wire}" }.toList()
            return fit(category.title(chinese), essential, details,
                if (chinese) "近期按钮操作" else "Recent button presses", buttons)
        }

        internal fun fit(
            title: String, essential: List<String>, details: List<String>, heading: String, steps: List<String>,
        ): DiagnosticShare {
            val summary = essential + details
            for (count in steps.size downTo 0) {
                val section = if (count == 0) emptyList() else listOf("", heading) + steps.take(count)
                val body = (summary + section).joinToString("\n")
                val query = issueQuery(title, body)
                if (query != null) return DiagnosticShare(title, body, query)
            }
            val body = essential.joinToString("\n")
            return DiagnosticShare(title, body, issueQuery(title, body))
        }

        private fun issueQuery(title: String, body: String): String? {
            val query = "title=${encodeQueryValue(title)}&body=${encodeQueryValue(body)}"
            val url = "$DIAGNOSTIC_ISSUE_BASE?$query"
            return query.takeIf { url.toByteArray(Charsets.UTF_8).size <= DIAGNOSTIC_ISSUE_LIMIT }
        }

        private fun encodeQueryValue(value: String) = buildString {
            val hex = "0123456789ABCDEF"
            for (byte in value.toByteArray(Charsets.UTF_8)) {
                val index = byte.toInt() and 255
                val char = index.toChar()
                if (char in 'A'..'Z' || char in 'a'..'z' || char in '0'..'9' || char in "-._~") append(char)
                else {
                    append('%')
                    append(hex[index shr 4])
                    append(hex[index and 15])
                }
            }
        }
    }
}
