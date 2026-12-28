package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.LocalDate

/**
 * User report 2026-12-12: right after midnight today was empty, and "Continue to yesterday" floated far below the
 * centred empty line, indented to a timeline column that wasn't there. The link now sits under the empty line.
 */
class DayEndTest {
    private val yesterday = LocalDate.of(2026, 12, 11)

    @Test fun anEmptyDayPutsTheWayToTheDayBeforeUnderItsLine() {
        assertEquals(DayEnd(emptyLine = true, underEmptyLine = yesterday, earlierAtEnd = null),
            dayEnd(loaded = true, loadFailed = false, hasRecords = false, before = yesterday))
    }

    @Test fun aDayWithRecordsEndsWithTheWayToTheDayBefore() {
        assertEquals(DayEnd(emptyLine = false, underEmptyLine = null, earlierAtEnd = yesterday),
            dayEnd(loaded = true, loadFailed = false, hasRecords = true, before = yesterday))
    }

    @Test fun theFirstDayWithNothingBeforeItShowsOnlyItsLine() {
        assertEquals(DayEnd(emptyLine = true, underEmptyLine = null, earlierAtEnd = null),
            dayEnd(loaded = true, loadFailed = false, hasRecords = false, before = null))
    }

    @Test fun aDayBeforeTheFirstEntryOffersTheLaterDayOnlyAfterALoadedEmptyResult() {
        val next = yesterday.plusDays(2)
        assertEquals(next, dayEnd(true, false, false, null, next).underEmptyLine)
        assertEquals(yesterday, dayEnd(true, false, false, yesterday, next).underEmptyLine)
        assertEquals(null, dayEnd(false, false, false, null, next).underEmptyLine)
        assertEquals(null, dayEnd(true, true, false, null, next).underEmptyLine)
        assertEquals(null, dayEnd(true, false, true, null, next).underEmptyLine)
    }

    @Test fun aCleanupNoticeStillLeadsBackToKnownHistoryOnceWithoutAnEmptyDayIllustration() {
        for (records in listOf(false, true)) {
            assertEquals(DayEnd(false, null, yesterday),
                dayEnd(true, false, records, yesterday, cleanupVisible = true))
        }
        assertEquals(DayEnd(false, null, yesterday), dayEnd(true, true, false, yesterday, cleanupVisible = true))
        assertEquals(DayEnd(false, null, null), dayEnd(true, false, false, null, cleanupVisible = true))
    }

    @Test fun aFailedReadShowsItsRetryRowInsteadOfTheEmptyLine() {
        assertEquals(false, dayEnd(loaded = true, loadFailed = true, hasRecords = false, before = yesterday).emptyLine)
        assertEquals(DayEnd(emptyLine = false, underEmptyLine = null, earlierAtEnd = null),
            dayEnd(loaded = false, loadFailed = false, hasRecords = false, before = yesterday))
    }
}
