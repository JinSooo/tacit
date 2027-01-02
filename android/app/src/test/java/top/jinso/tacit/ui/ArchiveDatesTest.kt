package top.jinso.tacit.ui

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.backup.PhonePoint
import top.jinso.tacit.backup.PhoneScope
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings
import java.time.Instant
import java.time.YearMonth
import java.time.ZoneId

class ArchiveDatesTest {
    private val start = Instant.parse("2026-12-31T16:30:00Z")
    private val format = UiFormat(TestStrings(AppLang.ZH), AppLang.ZH, true, ZoneId.of("Asia/Taipei"))
    private fun entry(i: Int, clips: Int = 0) =
        PhonePoint(i.toString(16).padStart(64, '0'), start.minusSeconds(i * 86400L).toEpochMilli(), clips, PhoneScope.All)

    @Test fun theLatestTextRemainsFirstEvenIfOnlyLastYearsArchiveIncludesSound() {
        val points = List(366) { entry(it, if (it == 365) 2 else 0) }
        val all = ArchiveDates(points, format, false)
        assertTrue(all.canFilter)
        assertEquals(1, all.audioCount)
        assertEquals(13, all.months.size)
        assertEquals(points, all.months.values.flatten())
        assertSame(points.first(), all.rows.first())
        val audio = ArchiveDates(points, format, true)
        assertEquals(listOf(points.last()), audio.rows)
        assertTrue(audio.months.isEmpty())
        assertSame(points.first(), all.rows.first())
    }

    @Test fun monthHeadingsUseTheSameTimeZoneAsTheDateAndKeepSeparateSavesOnOneDay() {
        val first = entry(0)
        val earlier = first.copy(id = "a".repeat(64), time = first.time - 60_000)
        val points = listOf(first, earlier) + (1..31).map { entry(it) }
        val january = YearMonth.of(2027, 1)
        assertEquals(listOf(first, earlier), ArchiveDates(points, format, false).months[january])
        val west = UiFormat(TestStrings(AppLang.EN), AppLang.EN, false, ZoneId.of("America/Vancouver"))
        assertFalse(ArchiveDates(points, west, false).months.containsKey(january))
        assertEquals("January 2027", calendarMonthTitle(january, AppLang.EN, TestStrings(AppLang.EN)))
    }

    @Test fun aShortListNeedsNoExtraStepAndAUniformListHasNoEmptyFilter() {
        val text = List(31) { entry(it) }
        val dates = ArchiveDates(text, format, true)
        assertFalse(dates.canFilter)
        assertTrue(dates.months.isEmpty())
        assertEquals(text, dates.rows)
        val sound = List(44) { entry(it, 1) }
        val onlyAudio = ArchiveDates(sound, format, false)
        assertFalse(onlyAudio.canFilter)
        assertEquals(sound, onlyAudio.rows)
    }
}
