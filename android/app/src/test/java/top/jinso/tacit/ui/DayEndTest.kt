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
        assertEquals(DayEnd(emptyLine = true, earlierUnderEmptyLine = yesterday, earlierAtEnd = null),
            dayEnd(loaded = true, loadFailed = false, hasRecords = false, before = yesterday))
    }

    @Test fun aDayWithRecordsEndsWithTheWayToTheDayBefore() {
        assertEquals(DayEnd(emptyLine = false, earlierUnderEmptyLine = null, earlierAtEnd = yesterday),
            dayEnd(loaded = true, loadFailed = false, hasRecords = true, before = yesterday))
    }

    @Test fun theFirstDayWithNothingBeforeItShowsOnlyItsLine() {
        assertEquals(DayEnd(emptyLine = true, earlierUnderEmptyLine = null, earlierAtEnd = null),
            dayEnd(loaded = true, loadFailed = false, hasRecords = false, before = null))
    }

    @Test fun aFailedReadShowsItsRetryRowInsteadOfTheEmptyLine() {
        assertEquals(false, dayEnd(loaded = true, loadFailed = true, hasRecords = false, before = yesterday).emptyLine)
        assertEquals(DayEnd(emptyLine = false, earlierUnderEmptyLine = null, earlierAtEnd = null),
            dayEnd(loaded = false, loadFailed = false, hasRecords = false, before = yesterday))
    }
}
