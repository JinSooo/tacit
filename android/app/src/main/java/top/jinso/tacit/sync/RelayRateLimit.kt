package top.jinso.tacit.sync

import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

/** One cooldown per relay space, shared by polling, sync and original reads. */
internal class RelayRateLimit(
    private val elapsed: () -> Long = { System.nanoTime() / 1_000_000 },
    private val wallTime: () -> Long = System::currentTimeMillis,
) {
    private companion object {
        val httpDate = DateTimeFormatter.ofPattern("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US)
        const val MAX_RETRY_AFTER_SECONDS = 6 * 60 * 60L
    }

    private val limits = mutableMapOf<String, Cooldown>()

    internal class Cooldown(val until: Long, val delay: Long)

    @Synchronized fun beforeRequest(space: String): Cooldown? = limits[space]?.also {
        if (elapsed() < it.until) throw RelayStatus(429)
    }

    @Synchronized fun afterResponse(space: String, previous: Cooldown?, status: Int, retryAfter: String?) {
        val current = limits[space]
        if (status == 429) {
            // A concurrent success may have reset the delay while this request was in flight.
            if (current != null && current !== previous) return
            val delay = ((current?.delay ?: 30_000) * 2).coerceAtMost(3_600_000)
            val wait = maxOf(delay, retryAfterMillis(retryAfter))
            limits[space] = Cooldown(elapsed() + wait, delay)
        } else if (status in 200..299 && current === previous) {
            limits.remove(space)
        }
    }

    private fun retryAfterMillis(header: String?): Long {
        val value = header?.trim()?.takeIf { it.isNotEmpty() } ?: return 0
        if (value.all { it in '0'..'9' }) {
            return minOf(value.toLongOrNull() ?: MAX_RETRY_AFTER_SECONDS, MAX_RETRY_AFTER_SECONDS) * 1_000
        }
        if (value.length != 29) return 0
        return try {
            val date = LocalDateTime.parse(value, httpDate)
            if (httpDate.format(date) != value) return 0
            (date.toInstant(ZoneOffset.UTC).toEpochMilli() - wallTime())
                .coerceIn(0, MAX_RETRY_AFTER_SECONDS * 1_000)
        } catch (_: DateTimeParseException) {
            0
        }
    }
}
