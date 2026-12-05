package top.jinso.tacit.sync

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.Duration
import java.time.Instant
import java.time.LocalDate

class TimelineCatchUpTest {
    private val start = Instant.parse("2026-12-05T14:00:00Z")
    private var time = start
    private val today = LocalDate.parse("2026-12-05")
    private val todayRange = TimelineDayRange(Instant.parse("2026-12-05T00:00:00Z"), Instant.parse("2026-12-06T00:00:00Z"))
    private val yesterday = LocalDate.parse("2026-12-04")
    private val yesterdayRange = TimelineDayRange(Instant.parse("2026-12-04T00:00:00Z"), Instant.parse("2026-12-05T00:00:00Z"))

    private fun item(id: String, draft: Boolean = false, late: Boolean = false) = TimelineItem(
        id, Instant.parse("2026-12-05T10:00:00Z"), "Seed swap", "", listOf("claude"), emptySet(), setOf(id), draft, late = late,
    )

    private fun day(
        drafts: List<TimelineItem> = listOf(item("draft", draft = true)), cutoff: Instant? = start.minus(Duration.ofMinutes(45)),
        items: List<TimelineItem> = emptyList(), range: TimelineDayRange = todayRange,
    ) = TimelineDay("Seed swap planned.", items, drafts, range, range, cutoff)

    @Test fun admissionMatchesTheSharedFixture() {
        val samples = JSONArray(File("../../schema/fixtures/timeline-catch-up.json").readText())
        assertTrue(samples.length() > 0)
        for (index in 0 until samples.length()) {
            val sample = samples.getJSONObject(index)
            fun ago(key: String) = if (sample.isNull(key)) null else start.minusMillis((sample.getDouble(key) * 60_000).toLong())
            assertEquals(sample.getString("name"), sample.getBoolean("request"),
                TimelineCatchUp.shouldRequest(sample.getInt("drafts"), ago("cutoffMinutesAgo"), ago("lastRequestMinutesAgo"), start))
        }
    }

    @Test fun targetIsTheComputersCurrentDayWithDrafts() {
        val late = day(drafts = listOf(item("late", draft = true, late = true)), range = yesterdayRange)
        val snapshot = TimelineSnapshot(mapOf(yesterday to late, today to day(drafts = listOf(item("a", true), item("b", true)))))
        assertEquals(CatchUpTarget(today, 2, start.minus(Duration.ofMinutes(45))), snapshot.catchUpTarget(start))
        // A late draft keeps showing on its past day, but that day is not the one to catch up.
        assertNull(TimelineSnapshot(mapOf(yesterday to late)).catchUpTarget(start))
        assertNull(TimelineSnapshot(mapOf(today to day(drafts = emptyList()))).catchUpTarget(start))
        // Once the computer's day has ended its drafts lapse, so there is nothing to ask for.
        assertNull(TimelineSnapshot(mapOf(today to day())).catchUpTarget(todayRange.end))
    }

    @Test fun asksOnlyWhileTodayIsOnScreenAndAtMostEveryHalfHour() {
        val requests = TimelineCatchUpRequests { time }
        val snapshot = TimelineSnapshot(mapOf(today to day()))
        assertNull(requests.due(snapshot))
        requests.foreground = true
        assertNull(requests.due(snapshot))
        requests.todayShown = true
        assertEquals("2026-12-05", requests.due(snapshot)?.getString("date"))
        assertNull(requests.due(snapshot))
        time = start.plus(Duration.ofMinutes(29))
        assertNull(requests.due(snapshot))
        time = start.plus(Duration.ofMinutes(30))
        assertEquals("2026-12-05", requests.due(snapshot)?.getString("date"))
    }

    @Test fun refreshesFasterUntilThePolishedDayChanges() {
        val requests = TimelineCatchUpRequests { time }.apply { foreground = true; todayShown = true }
        val before = TimelineSnapshot(mapOf(today to day()))
        val request = checkNotNull(requests.due(before))
        val queued = JSONObject().put("request", JSONObject().put("id", "01JCATCHUP").put("status", "queued"))

        requests.accepted(request, JSONObject().put("request", JSONObject.NULL), before)
        assertEquals(30_000L, requests.refreshDelay(before))

        requests.accepted(request, queued, before)
        assertEquals(10_000L, requests.refreshDelay(before))
        // New drafts alone do not end the wait: an active conversation keeps adding them.
        val busier = TimelineSnapshot(mapOf(today to day(drafts = listOf(item("draft", true), item("more", true)))))
        assertEquals(10_000L, requests.refreshDelay(busier))
        val polished = TimelineSnapshot(mapOf(today to day(drafts = emptyList(), cutoff = start, items = listOf(item("draft")))))
        assertEquals(30_000L, requests.refreshDelay(polished))

        requests.accepted(request, queued, before)
        time = start.plus(Duration.ofMinutes(3))
        assertEquals(30_000L, requests.refreshDelay(before))

        time = start
        requests.accepted(request, queued, before)
        requests.foreground = false
        assertEquals(30_000L, requests.refreshDelay(before))
    }
}
