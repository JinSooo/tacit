package top.jinso.tacit.ui

import java.time.LocalDate

internal fun weekDates(selected: LocalDate, today: LocalDate): List<LocalDate> {
    val monday = selected.minusDays(selected.dayOfWeek.value - 1L)
    return (0L..6L).map(monday::plusDays).takeWhile { it <= today }
}

internal fun weekLine(summary: String?, titles: List<String>): String =
    summary?.trim()?.takeIf { it.isNotEmpty() }
        ?: titles.map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(3).joinToString(" · ")
