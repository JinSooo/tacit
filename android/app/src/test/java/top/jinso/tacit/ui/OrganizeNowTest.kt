package top.jinso.tacit.ui

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineItem
import java.time.Instant
import java.time.LocalDate

class OrganizeNowTest {
    private val ready = OrganizeNowStatus.Ready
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
        val cooldown = checkNotNull(organizeCooldown(response, now, 3_000))
        assertEquals(R.string.model_error_quota, cooldown.text)
        assertEquals(cooldown, organizeNowStatus(cooldown, listOf(draft), 62_999))
        assertEquals(ready, organizeNowStatus(cooldown, listOf(draft), 63_000))
        assertNull(organizeCooldown(JSONObject().put("cooldown", JSONObject.NULL), now, 3_000))
    }

    @Test fun anErrorIsShownForOneIntervalThenRestoresTheAction() {
        val error = OrganizeNowStatus.Note(R.string.organize_request_failed, 12_000)
        assertEquals(error, organizeNowStatus(error, listOf(draft), 1_000))
        assertEquals(ready, organizeNowStatus(error, listOf(draft), 12_000))
    }
}
