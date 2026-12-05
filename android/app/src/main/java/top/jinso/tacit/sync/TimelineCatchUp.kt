package top.jinso.tacit.sync

import org.json.JSONObject
import java.time.Duration
import java.time.Instant
import java.time.LocalDate

/**
 * Opening today's timeline asks the computer to catch it up, as the Mac and Windows windows do
 * (docs/rules/timeline.md; the cases all three share are in schema/fixtures/timeline-catch-up.json).
 */
internal object TimelineCatchUp {
    val INTERVAL: Duration = Duration.ofMinutes(30)

    /** Only drafts can be caught up, and nothing new can be ready within half an hour of the last polish or request. */
    fun shouldRequest(drafts: Int, cutoff: Instant?, lastRequest: Instant?, now: Instant): Boolean =
        drafts > 0 &&
            (cutoff == null || Duration.between(cutoff, now) >= INTERVAL) &&
            (lastRequest == null || Duration.between(lastRequest, now) >= INTERVAL)
}

internal data class CatchUpTarget(val date: LocalDate, val drafts: Int, val cutoff: Instant?)

/** The computer's current day: the cached day whose drafts are still showing (they lapse when that day ends). */
internal fun TimelineSnapshot.catchUpTarget(now: Instant): CatchUpTarget? = days.entries
    .filter { (_, day) -> day.drafts.isNotEmpty() && day.draftRange?.contains(now) == true }
    .maxByOrNull { it.key }
    ?.let { (date, day) -> CatchUpTarget(date, day.drafts.size, day.cutoff) }

/**
 * Asks only while today's timeline is on screen in the foreground. Once the computer accepts a direct request, the page
 * refreshes every 10 seconds, as the Mac does, until that day's polished part changes or three minutes pass.
 */
internal class TimelineCatchUpRequests(private val now: () -> Instant = Instant::now) {
    @Volatile var foreground = false
    @Volatile var todayShown = false
    private var requestedAt: Instant? = null
    private var waiting: Waiting? = null

    private data class Polished(val cutoff: Instant?, val overview: String?, val items: List<TimelineItem>)
    private data class Waiting(val date: LocalDate, val polished: Polished?, val until: Instant)
    private fun TimelineDay.polished() = Polished(cutoff, overview, items)

    /** The request body when a catch-up is due. It counts as asked even if sending then fails. */
    @Synchronized fun due(snapshot: TimelineSnapshot): JSONObject? {
        if (!foreground || !todayShown) return null
        val time = now()
        val target = snapshot.catchUpTarget(time) ?: return null
        if (!TimelineCatchUp.shouldRequest(target.drafts, target.cutoff, requestedAt, time)) return null
        requestedAt = time
        return JSONObject().put("date", target.date.toString())
    }

    /** The computer queued a catch-up, or joined one already queued. A null request means it had nothing to add. */
    @Synchronized fun accepted(request: JSONObject, reply: JSONObject, snapshot: TimelineSnapshot) {
        if (reply.optJSONObject("request") == null) return
        val date = LocalDate.parse(request.getString("date"))
        waiting = Waiting(date, snapshot.days[date]?.polished(), now().plus(WAIT))
    }

    @Synchronized fun refreshDelay(snapshot: TimelineSnapshot): Long {
        val current = waiting ?: return REFRESH.toMillis()
        if (!foreground || now() >= current.until || snapshot.days[current.date]?.polished() != current.polished) {
            waiting = null
            return REFRESH.toMillis()
        }
        return WAITING_REFRESH.toMillis()
    }

    companion object {
        val REFRESH: Duration = Duration.ofSeconds(30)
        val WAITING_REFRESH: Duration = Duration.ofSeconds(10)
        val WAIT: Duration = Duration.ofMinutes(3)
    }
}
