package top.jinso.tacit.ui

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineItem
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

class OrganizeNowTest {
    private val ready = OrganizeNowStatus.Ready
    private val shanghai = ZoneId.of("Asia/Shanghai")
    private val date = LocalDate.of(2030, 5, 1)
    private val draft = LocalTimelineItem(date, TimelineItem(
        "exhibit", Instant.EPOCH, "去看展", "", emptyList(), emptySet(), emptySet(), draft = true,
    ))

    @Test fun onlyTodayWithDraftsAndAViewerConnectionOffersTheAction() {
        assertTrue(organizeNowVisible(today = true, drafts = 1, view = true, connected = true, status = ready))
        assertFalse(organizeNowVisible(today = false, drafts = 1, view = true, connected = true, status = ready))
        assertFalse(organizeNowVisible(today = true, drafts = 0, view = true, connected = true, status = ready))
        assertFalse(organizeNowVisible(today = true, drafts = 1, view = false, connected = true, status = ready))
        assertFalse(organizeNowVisible(today = true, drafts = 1, view = true, connected = false, status = ready))
        assertFalse(organizeNowVisible(today = true, drafts = 1, view = true, connected = true, status = OrganizeNowStatus.Unavailable))
        assertEquals(OrganizeNowStatus.Unavailable, organizeNowStatus(OrganizeNowStatus.Unavailable, listOf(draft), 900_000))
    }

    @Test fun workingEndsWhenDraftsChangeOrTheTimeoutElapses() {
        val working = OrganizeNowStatus.Working(listOf(draft), 120_000)
        assertEquals(working, organizeNowStatus(working, listOf(draft), 119_999))
        assertEquals(ready, organizeNowStatus(working, listOf(draft), 120_000))
        val changed = draft.copy(item = draft.item.copy(description = "周日下午"))
        assertEquals(ready, organizeNowStatus(working, listOf(changed), 1_000))
        assertEquals(ready, organizeNowStatus(working, emptyList(), 1_000))
    }

    @Test fun displaysCooldownCauseUntilItsDeadlineThenRestoresTheAction() {
        val response = JSONObject("""{"request":null,"already_organizing":true,"cooldown":{"kind":"quota","until":"2030-05-01T08:01:00+08:00"}}""")
        val now = Instant.parse("2030-05-01T00:00:00Z")
        val cooldown = checkNotNull(organizeCooldown(response, now, 3_000, shanghai))
        assertEquals(R.string.organize_waiting_quota, cooldown.text)
        assertEquals("08:01", cooldown.time)
        assertEquals(cooldown, organizeNowStatus(cooldown, listOf(draft), 62_999))
        assertEquals(ready, organizeNowStatus(cooldown, listOf(draft), 63_000))
        assertNull(organizeCooldown(JSONObject().put("cooldown", JSONObject.NULL), now, 3_000))
        val budget = JSONObject("""{"cooldown":{"kind":"budget","until":"2030-05-02T00:00:00+08:00"}}""")
        assertEquals(OrganizeNowStatus.Note(R.string.organize_daily_limit, 3_000 + 16 * 3_600_000L), organizeCooldown(budget, now, 3_000, shanghai))
    }

    // 2026-12-14 用户报告：模型服务过载时点了现在整理，转两分钟就回到原样，不知道在等什么，也不知道整理好没有。
    @Test fun followsTheRequestThroughAPauseUntilItFinishes() {
        val now = Instant.parse("2030-05-01T04:19:00Z")
        fun reply(status: String, extra: String = "", cooldown: String = "null") = JSONObject(
            """{"request":{"id":"r1","status":"$status","created_at":"2030-05-01T04:19:00Z"$extra},"cooldown":$cooldown}""")
        val paused = checkNotNull(organizeFollow(reply("queued", cooldown = """{"kind":"server_error","until":"2030-05-01T12:36:00+08:00"}"""),
            listOf(draft), now, 1_000, shanghai)) as OrganizeNowStatus.Note
        assertEquals(R.string.organize_waiting_busy, paused.text)
        assertEquals("12:36", paused.time)
        assertEquals("r1", paused.request)
        // The pause ends while the request is still queued: keep following instead of offering the button again.
        val after = organizeNowStatus(paused, listOf(draft), paused.expires)
        assertEquals(OrganizeNowStatus.Working(listOf(draft), paused.expires + 120_000, "r1"), after)
        // Followed work does not end just because one draft synced, and outlives the old two-minute timer while running.
        val running = checkNotNull(organizeFollow(reply("running"), listOf(draft), now, 200_000, shanghai)) as OrganizeNowStatus.Working
        assertEquals(running, organizeNowStatus(running, emptyList(), 300_000))

        val done = organizeFollow(reply("done"), listOf(draft), now, 400_000, shanghai) as OrganizeNowStatus.Working
        assertNull(done.request)
        assertEquals(ready, organizeNowStatus(done, emptyList(), 400_001))

        val left = organizeFollow(reply("done", ""","unfinished_drafts":1"""), listOf(draft), now, 400_000, shanghai)
        assertEquals(OrganizeNowStatus.Unfinished(1, Instant.parse("2030-05-01T04:19:00Z"), 460_000), left)
        assertEquals(left, organizeNowStatus(left!!, listOf(draft), 459_999))
        val later = draft.copy(item = draft.item.copy(id = "later", start = Instant.parse("2030-05-01T05:00:00Z")))
        assertEquals(ready, organizeNowStatus(left, listOf(later), 401_000))

        val failed = organizeFollow(reply("failed", ""","error":"quota""""), listOf(draft), now, 400_000, shanghai)
        assertEquals(OrganizeNowStatus.Note(R.string.model_error_quota, 412_000), failed)
        assertNull(organizeFollow(JSONObject("""{"request":null}"""), listOf(draft), now, 400_000, shanghai))
    }

    @Test fun anErrorIsShownForOneIntervalThenRestoresTheAction() {
        val error = OrganizeNowStatus.Note(R.string.organize_request_failed, 12_000)
        assertEquals(error, organizeNowStatus(error, listOf(draft), 1_000))
        assertEquals(ready, organizeNowStatus(error, listOf(draft), 12_000))
    }
}
