package top.jinso.tacit.ui

import java.time.Instant

/** 时间线的一行：普通段、淡显的零碎段、专注块，或折成一行的几段零碎内容。 */
internal sealed interface TimelineDisplayRow<out T> {
    data class Segment<T>(val value: T, val dim: Boolean) : TimelineDisplayRow<T>
    data class Focus<T>(val value: T) : TimelineDisplayRow<T>
    /** 相邻的两段或更多零碎内容，按开始时刻从早到晚。 */
    data class Folded<T>(val values: List<T>) : TimelineDisplayRow<T>
}

/**
 * 零碎段折叠和专注块的显示规则，和 Mac 共用样例 schema/fixtures/timeline-quiet-focus.json（Windows 已冻结，不实现）。
 * 按开始时刻从早到晚排，同一时刻保持输入顺序；相邻两段及以上的零碎段折成一行，中间夹着专注块或普通段就断开；
 * 单独一段零碎内容照常显示但淡显；专注块独占一行、不折叠。要新的在上面，把结果整个倒过来：折叠只看相邻，和方向无关。
 */
internal fun <T> foldTimeline(
    values: List<T>, start: (T) -> Instant, quiet: (T) -> Boolean, focus: (T) -> Boolean,
): List<TimelineDisplayRow<T>> {
    val rows = mutableListOf<TimelineDisplayRow<T>>()
    val run = mutableListOf<T>()
    fun flush() {
        when (run.size) {
            0 -> Unit
            1 -> rows += TimelineDisplayRow.Segment(run[0], dim = true)
            else -> rows += TimelineDisplayRow.Folded(run.toList())
        }
        run.clear()
    }
    for (value in values.sortedBy(start)) {
        when {
            focus(value) -> { flush(); rows += TimelineDisplayRow.Focus(value) }
            quiet(value) -> run += value
            else -> { flush(); rows += TimelineDisplayRow.Segment(value, dim = false) }
        }
    }
    flush()
    return rows
}
