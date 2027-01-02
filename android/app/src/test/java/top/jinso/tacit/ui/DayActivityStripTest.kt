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

    @Test fun aSingleConversationDoesNotNeedSubMinuteRulerMarks() {
        val ticks = dayTicks(at("18:31"), at("18:42"), zone)
        assertEquals(listOf(at("18:35"), at("18:40")), ticks.filter { it.labelled }.map { it.at })
        assertEquals((32..41).map { at("18:$it") }, ticks.map { it.at })
        val offset = dayTicks(at("18:31:20"), at("18:47:43"), zone)
        assertEquals((32..47).map { at("18:$it") }, offset.map { it.at })
        assertTrue(dayTicks(at("18:31"), at("18:33"), zone).any { it.at == at("18:31:30") })
    }

    @Test fun coverageKeepsWholeGapsAndAddsOnlyTheCoveredFractionsOfAPixel() {
        val start = at("10:00")
        fun clip(from: Long, to: Long) = TimelineDayRange(start.plusSeconds(from), start.plusSeconds(to))
        val spans = listOf(clip(0, 12), clip(17, 19), clip(32, 40))
        val coverage = dayCoverage(spans, start, start.plusSeconds(40), 4)
        assertEquals(listOf(1f, .4f, 0f, .8f), coverage.toList())
    }

    @Test fun activityMarksUseTheSamePitchAsIphoneAndStayInsideEachClip() {
        val first = at("10:00")
        val last = first.plusSeconds(16)
        val spans = listOf(TimelineDayRange(first, first.plusSeconds(12)),
            TimelineDayRange(last.minusMillis(250), last))
        val marks = dayCoverage(spans, first, last, 16, markPitch = 6f)
        assertEquals(listOf(0f, .5f, 1f, 1f, .5f, 0f, 0f, .5f, 1f, 1f, .5f, 0f, 0f, 0f, 0f, .25f), marks.toList())
    }

    @Test fun subpixelClipsConserveTheirDurationAtEveryDensity() {
        val start = at("00:00")
        val spans = List(1000) { i ->
            val time = start.plusSeconds(85L * i)
            TimelineDayRange(time, time.plusSeconds(15))
        }
        val end = spans.last().end
        for (width in listOf(280, 700, 1050)) {
            val coverage = dayCoverage(spans, start, end, width)
            assertTrue(coverage.all { it in 0f..1f })
            assertEquals(15_000.0 / Duration.between(start, end).seconds, coverage.average(), .000001)
        }
    }

    @Test fun theScaleUsesWholeLocalHoursEvenWhenTheFirstRecordingStartsOffTheHour() {
        val ticks = dayTicks(at("08:16:20"), at("18:42:00"), zone)
        assertTrue(ticks.isNotEmpty() && ticks.size <= 144)
        assertTrue(ticks.all { it.at > at("08:16:20") && it.at < at("18:42") })
        assertEquals(listOf(at("09:00"), at("12:00"), at("15:00"), at("18:00")),
            ticks.filter { it.labelled }.map { it.at })
        assertTrue(ticks.filter { it.major }.all { it.at.atZone(zone).minute == 0 })
    }

    @Test fun shortClipsUseWholeSecondsWithoutAnExtraTickAtEitherEndpoint() {
        val ticks = dayTicks(at("15:29:54.350"), at("15:30:04"), zone)
        assertEquals((55..63).map { at("15:29:00").plusSeconds(it.toLong()) }, ticks.map { it.at })
        assertTrue(ticks.single { it.at == at("15:30:00") }.labelled)
        assertTrue(dayTicks(at("15:30:00.10"), at("15:30:00.95"), zone).isEmpty())
    }

    @Test fun springAndAutumnClockChangesKeepEvenSpacingInElapsedTime() {
        val eastern = ZoneId.of("America/New_York")
        for ((date, hours) in listOf(LocalDate.of(2026, 3, 8) to 23, LocalDate.of(2026, 11, 1) to 25)) {
            val bounds = date.timelineRange(eastern)
            val times = dayTicks(bounds.start, bounds.end, eastern).map { it.at }
            val steps = (listOf(bounds.start) + times).zipWithNext { a, b -> Duration.between(a, b) }
            assertEquals(hours.toLong(), Duration.between(bounds.start, bounds.end).toHours())
            assertTrue(times.size in 1..144)
            assertEquals(1, steps.distinct().size)
            assertTrue(steps.first() > Duration.ZERO)
            assertTrue(times.last() < bounds.end && times.last() + steps.first() >= bounds.end)
        }
    }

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

    private fun TimelineScale.nearest(fraction: Double) = nearestIndex(fraction)?.let(points::get)

    @Test fun timeRulerAgreesWithIPhoneOnTiesAndDoesNotLoseRepeatedTimes() {
        val data = fixture("mobile-ruler")
        val start = at("08:00")
        val times = data.getJSONArray("offsets")
        val entries = List(times.length()) { index -> TimelineMark(index.toString(), start.plusSeconds(times.getLong(index))) }
        val scale = TimelineScale(start, entries.first().at, entries)
        assertEquals(entries, scale.points)
        val marks = data.getJSONArray("majorOffsets")
        assertEquals(List(marks.length()) { start.plusSeconds(marks.getLong(it)) },
            dayTicks(start, entries.first().at, zone).filter { it.major }.map { it.at })
        for (sample in data.getJSONArray("pinCases").objects()) {
            val locations = sample.getJSONArray("locations")
            val pins = buildList { scale.forEachPin(sample.getDouble("width")) { add(it) } }
            assertEquals(List(locations.length()) { locations.getDouble(it) }, pins)
        }
        val hits = data.getJSONArray("hits")
        for (i in 0 until hits.length()) {
            val hit = hits.getJSONObject(i)
            assertEquals(hit.getInt("row"), scale.nearestIndex(hit.getDouble("fraction")))
        }
    }

    @Test fun rulerFindsNearestVisibleRowAcrossTenThousandRecords() {
        val start = at("05:50")
        val points = List(10_000) { TimelineMark("turn-$it", start.plusSeconds(2L * it)) }
        val scale = TimelineScale(start, start.plusSeconds(20_000), listOf(
            TimelineMark("outside", start.minusSeconds(1)), TimelineMark("first", points[400].at),
        ) + points)
        assertEquals(10_001, scale.points.size)
        val pins = buildList { scale.forEachPin(300.0) { add(it) } }
        val expected = mutableListOf<Double>()
        for (point in scale.points.asReversed()) {
            val x = (scale.fraction(point.at) * 300).coerceIn(1.25, 298.75)
            if (expected.isEmpty() || x >= expected.last() + 4) expected.add(x)
        }
        assertEquals(expected, pins)
        assertTrue(pins.size <= 75)
        assertEquals("turn-0", scale.nearest(-1.0)?.key)
        assertEquals("turn-9999", scale.nearest(2.0)?.key)
        assertEquals("first", scale.nearest(800.0 / 20_000)?.key)
        assertEquals("first", scale.nearest(799.0 / 20_000)?.key)
        assertEquals("turn-399", scale.nearest(798.9 / 20_000)?.key)
        assertEquals(null, scale.nearest(Double.NaN))
        points.indices.step(57).forEach { index ->
            assertEquals(points[index].at, scale.nearest(scale.fraction(points[index].at))?.at)
        }
    }

    @Test fun rulerUsesOnlyVisibleDestinationsBeforeAndAfterExpandingAFold() {
        val group = listOf("sample", "compare").map { shared(items.getValue(it)) }
        val fold = TimelineLine.Fold("heading", group, false)
        val hidden = timelineAnchors(listOf(fold))
        assertEquals(listOf("heading", "heading"), hidden.map { it.key })
        val open = timelineAnchors(listOf(fold.copy(open = true)) + group.map { TimelineLine.Row(it, member = true) })
        assertEquals(group.map { it.key }, open.map { it.key })
        assertEquals(hidden.map { it.at }, open.map { it.at })
    }
}
