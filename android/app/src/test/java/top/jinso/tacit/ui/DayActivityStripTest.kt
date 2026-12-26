package top.jinso.tacit.ui

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.audio.OwnWords
import top.jinso.tacit.audio.UntranscribedInfo
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.*
import java.io.File
import java.time.Duration
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId

class DayActivityStripTest {
    private val day = LocalDate.parse("2026-05-10")
    private val zone = ZoneId.of("Asia/Taipei")
    private fun at(clock: String) = day.atTime(LocalTime.parse(clock)).atZone(zone).toInstant()
    private fun span(from: String, to: String) = TimelineDayRange(at(from), at(to))
    private fun shared(item: TimelineItem) = PhoneTimelineEntry.Shared(LocalTimelineItem(day, item), emptyList(), emptySet())
    private fun fixture(name: String) = JSONObject(File("../../schema/fixtures/$name.json").readText())
    private val items = fixture("timeline-reading").getJSONArray("items").objects().items().associateBy { it.id }

    @Test fun sharedPresenceKeepsTheGapAndIgnoresReversedIntervals() {
        val raw = fixture("timeline-presence").put("id", "sample").put("title", "样张")
        for (field in listOf("t_start", "t_end")) raw.put(field, at(raw.getString(field)).toString())
        for (interval in raw.getJSONArray("active_intervals").objects()) {
            for (field in listOf("start", "end")) interval.put(field, at(interval.getString(field)).toString())
        }
        val expected = raw.getJSONArray("expected").objects().map { span(it.getString("start"), it.getString("end")) }
        val item = listOf(raw).items().single()
        assertEquals(expected.last().end, item.lastActivity)
        assertEquals(DayActivity(expected, expected), dayActivity(listOf(shared(item)), day, zone))
    }

    @Test fun anInstantADelayedAnswerOrAnUnlocatedTotalAddsNoInk() {
        val instant = items.getValue("sample")
        val idle = items.getValue("idle")
        val legacy = items.getValue("compare")
        assertEquals(at("11:00"), instant.lastActivity)
        val none = listOf(instant, items.getValue("separate"), legacy.copy(activeIntervals = emptyList()),
            idle.copy(activeSeconds = 0.0))
        assertTrue(dayActivity(none.map(::shared), day, zone).all.isEmpty())
        assertEquals(listOf(span("11:05", "11:12"), span("16:10", "16:12")),
            dayActivity(listOf(shared(idle), shared(legacy)), day, zone).all)
    }

    @Test fun deviceFilterAndQuietOverlapFollowTheVisibleRows() {
        val computer = items.getValue("proof").copy(quiet = true, devices = setOf("mac-1"))
        val other = items.getValue("other").copy(devices = setOf("win-1"))
        val local = record("phone", "18:16", "18:21")
        val phone = LocalConversationDays(listOf(AudioConversationRow("conversation", local.start,
            listOf(local), false, end = local.end!!)), zone)
        val days = mapOf(day to LocalTimelineDay(null, listOf(computer, other).map { LocalTimelineItem(day, it) }))
        fun visible(device: String?): DayActivity {
            val groups = phone.groupsFor(day, days, setOf(local.id), device, "android", zone)
            return dayActivity(groups.flatMap { it.members }, day, zone)
        }
        assertEquals(listOf(span("18:16", "18:21")), visible("android").all)
        assertEquals(DayActivity(listOf(span("18:00", "18:20")), emptyList()), visible("mac"))
        assertEquals(listOf(span("18:21", "18:25")), visible("win").all)
        assertEquals(DayActivity(listOf(span("18:00", "18:25")), listOf(span("18:16", "18:25"))), visible(null))
    }

    private fun record(id: String, from: String, to: String) = HistoryRecord(id, Sources.AUDIO, "", "试音",
        at(from).toEpochMilli(), at(to).toEpochMilli(), null, "normal", null, 0)

    @Test fun phoneConversationsAndPreviewsOnlyCountTheirTimedParts() {
        val clips = listOf(record("one", "08:00", "08:01"), record("two", "08:14", "08:16"))
        val row = AudioConversationRow("morning", clips.first().start, clips, false, end = clips.last().end!!)
        val preview = UntranscribedInfo(row.start, 180_000, UntranscribedInfo.State.PREVIEW_ONLY,
            clips.map { OwnWords(it.start, it.end!!, it.body) })
        val expected = listOf(span("08:00", "08:01"), span("08:14", "08:16"))
        for (local in listOf(row, row.copy(records = emptyList(), untranscribedInfo = preview))) {
            assertEquals(expected, dayActivity(listOf(PhoneTimelineEntry.Local(local)), day, zone).all)
        }
    }

    @Test fun aSpanningConversationStopsAtLocalMidnightEvenOnAShortDay() {
        val night = shared(items.getValue("night"))
        val midnight = day.timelineRange(zone).end
        assertEquals(listOf(TimelineDayRange(at("23:50"), midnight)), dayActivity(listOf(night), day, zone).all)
        assertEquals(listOf(TimelineDayRange(midnight, midnight.plusSeconds(600))),
            dayActivity(listOf(night), day.plusDays(1), zone).all)
        val date = LocalDate.parse("2026-03-08")
        val pacific = ZoneId.of("America/Los_Angeles")
        val bounds = date.timelineRange(pacific)
        assertEquals(23L, Duration.between(bounds.start, bounds.end).toHours())
        val long = items.getValue("night").copy(start = bounds.start.minusSeconds(60),
            end = bounds.end.plusSeconds(60), activeSeconds = 23 * 3600.0 + 120)
        assertEquals(listOf(bounds), dayActivity(listOf(shared(long)), date, pacific).all)
    }
}
