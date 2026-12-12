package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import top.jinso.tacit.sync.TimelineDay
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.timelineRange
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.YearMonth
import java.time.ZoneId

class TimelineDatePickerTest {
    @Test fun sevenDayTargetsFitOnSmallPhones() {
        for (width in 308..600) {
            val inset = calendarInset(width)
            assertEquals(0, inset % 4)
            assertTrue((width - 2 * inset) / 7 >= if (width < 336) 44 else 48)
        }
    }

    @Test fun todayFollowsTheCurrentZoneAndDstMidnightWhileAChosenDateStaysPut() {
        val beforeMidnight = Instant.parse("2018-11-04T02:59:59Z")
        val atMidnight = Instant.parse("2018-11-04T03:00:00Z")
        val saoPaulo = ZoneId.of("America/Sao_Paulo")
        val before = TimelineClock(beforeMidnight, saoPaulo)
        val after = TimelineClock(atMidnight, saoPaulo)
        val third = LocalDate.parse("2018-11-03")
        val fourth = third.plusDays(1)
        assertEquals(atMidnight, before.nextChange(emptyList()))
        assertEquals(1, atMidnight.atZone(saoPaulo).hour)
        assertEquals(third, before.selectedDay(null))
        assertEquals(fourth, after.selectedDay(null))
        assertEquals(third, after.selectedDay(third))
        assertEquals(third, after.copy(zone = ZoneId.of("America/Lima")).selectedDay(null))
        assertEquals(third, after.copy(zone = ZoneId.of("America/Lima")).selectedDay(fourth))
        assertEquals("01:00", UiFormat(TestStrings(AppLang.ZH), AppLang.ZH, true, saoPaulo).clock(atMidnight.toEpochMilli()))
    }

    @Test fun clockRefreshesWhenTheHubsDraftsExpireBetweenLocalMidnights() {
        val now = Instant.parse("2026-12-03T15:30:00Z")
        val date = LocalDate.parse("2026-12-03")
        val range = date.timelineRange(ZoneId.of("Asia/Taipei"))
        val zone = ZoneId.of("Asia/Tokyo")
        val draft = TimelineItem("draft", now.minusSeconds(3600), "展览", "", emptyList(), emptySet(), emptySet(), draft = true)
        val days = listOf(TimelineDay(null, emptyList(), listOf(draft), range))
        assertEquals(range.end, TimelineClock(now, zone).nextChange(days))
        assertEquals(date.plusDays(1).timelineRange(zone).end, TimelineClock(range.end, zone).nextChange(days))
    }

    @Test fun monthGridAlignsFirstWeekdayMarksContentAndDisablesFutureDays() {
        val today = LocalDate.of(2026, 11, 26)
        val selected = LocalDate.of(2026, 11, 24)
        val available = setOf(LocalDate.of(2026, 11, 1), selected, today, LocalDate.of(2026, 11, 27))
        // 2026-11-01 is a Sunday: Monday-first has 6 leading empty slots.
        val zhCells = monthGrid(YearMonth.of(2026, 11), selected, today, available, DayOfWeek.MONDAY)
        assertEquals(0, zhCells.size % 7)
        assertEquals(6, zhCells.takeWhile { it.date == null }.size)
        assertEquals(LocalDate.of(2026, 11, 1), zhCells[6].date)
        assertTrue(zhCells[6].hasContent)
        assertTrue(zhCells[6].enabled)

        val selectedCell = zhCells.single { it.date == selected }
        assertTrue(selectedCell.isSelected)
        assertFalse(selectedCell.isToday)
        assertTrue(selectedCell.hasContent)
        assertTrue(selectedCell.enabled)

        val todayCell = zhCells.single { it.date == today }
        assertTrue(todayCell.isToday)
        assertFalse(todayCell.isSelected)
        assertTrue(todayCell.hasContent)
        assertTrue(todayCell.enabled)

        // Future dates are disabled and must never show an activity dot even if present in availableDays.
        val futureCell = zhCells.single { it.date == LocalDate.of(2026, 11, 27) }
        assertFalse(futureCell.enabled)
        assertFalse(futureCell.hasContent)

        assertEquals(
            "2026 年 11 月 26 日，今天，有记录",
            calendarDayAccessibilityLabel(todayCell, AppLang.ZH, TestStrings(AppLang.ZH)),
        )
        assertEquals(
            "November 26, 2026, Today, has activity",
            calendarDayAccessibilityLabel(todayCell, AppLang.EN, TestStrings(AppLang.EN)),
        )
        assertEquals(
            "November 27, 2026",
            calendarDayAccessibilityLabel(futureCell, AppLang.EN, TestStrings(AppLang.EN)),
        )

        // Sunday-first has 0 leading empty slots for 2026-11-01.
        val enCells = monthGrid(YearMonth.of(2026, 11), selected, today, available, DayOfWeek.SUNDAY)
        assertEquals(0, enCells.size % 7)
        assertEquals(LocalDate.of(2026, 11, 1), enCells[0].date)
    }

    @Test fun nextMonthAndReturnToTodayRespectCurrentDate() {
        val today = LocalDate.of(2026, 11, 26)
        val currentMonth = YearMonth.of(2026, 11)
        val previousMonth = YearMonth.of(2026, 10)

        assertFalse(canGoToNextMonth(currentMonth, today))
        assertTrue(canGoToNextMonth(previousMonth, today))

        assertFalse(showsReturnToToday(today, currentMonth, today))
        assertTrue(showsReturnToToday(today.minusDays(1), currentMonth, today))
        assertTrue(showsReturnToToday(today, previousMonth, today))
    }

    @Test fun monthHeadingAndWeekdayHeadersFollowAppLanguage() {
        val month = YearMonth.of(2026, 11)
        assertEquals("2026 年 11 月", calendarMonthTitle(month, AppLang.ZH, TestStrings(AppLang.ZH)))
        assertEquals("November 2026", calendarMonthTitle(month, AppLang.EN, TestStrings(AppLang.EN)))

        val zhHeaders = calendarWeekdayHeaders(AppLang.ZH)
        assertEquals(7, zhHeaders.size)
        assertEquals("一", zhHeaders.first())
        assertEquals("日", zhHeaders.last())

        val enHeaders = calendarWeekdayHeaders(AppLang.EN)
        assertEquals(7, enHeaders.size)
        assertEquals("Sun", enHeaders.first())
        assertEquals("Sat", enHeaders.last())
    }
}
