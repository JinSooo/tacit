package top.jinso.tacit.audio

import java.math.BigInteger

internal class SegmentDeleteInvalid(val reason: String) : IllegalArgumentException(reason)

private fun proven(condition: Boolean) {
    if (!condition) throw SegmentDeleteInvalid("needs_review")
}

/** Times and frames use half-open intervals. Null end means the line has no trustworthy end. */
internal data class SegmentSpan(val start: Long, val end: Long?) {
    fun until(): Long = end?.takeIf { it > start } ?: throw SegmentDeleteInvalid("needs_review")
    fun intersects(other: SegmentSpan) = start < other.until() && other.start < until()
}

internal data class SegmentAnchor(val us: Long, val frame: Long)

/** Each bound is a monotone track. Both extreme calibrations must yield identical integer endpoints. */
internal class SegmentTrack(
    private val lower: List<SegmentAnchor>,
    private val upper: List<SegmentAnchor> = lower,
) {
    init {
        for (anchors in listOf(lower, upper)) {
            proven(anchors.size > 1 && anchors.first().frame >= 0 &&
                anchors.zipWithNext().all { (a, b) -> a.us < b.us && a.frame < b.frame })
        }
    }

    fun samples(span: SegmentSpan): LongRange {
        fun map(time: Long, ceil: Boolean, anchors: List<SegmentAnchor>): Long {
            val found = anchors.binarySearchBy(time) { it.us }
            if (found >= 0) return anchors[found].frame
            val next = -found - 1
            proven(next in 1 until anchors.size)
            val a = anchors[next - 1]
            val b = anchors[next]
            val delta = (time.toBigInteger() - a.us.toBigInteger()) * (b.frame - a.frame).toBigInteger()
            val (frames, remainder) = delta.divideAndRemainder(b.us.toBigInteger() - a.us.toBigInteger())
            // Strictly between monotone anchors, the quotient is in [0, b.frame - a.frame).
            return a.frame + frames.toLong() + if (ceil && remainder != BigInteger.ZERO) 1 else 0
        }
        // Monotone pieces meet at integral samples, so their union has exactly these outer endpoints.
        fun endpoint(time: Long, ceil: Boolean): Long = map(time, ceil, lower).also {
            proven(it == map(time, ceil, upper))
        }
        return endpoint(span.start, false) until endpoint(span.until(), true)
    }
}

internal data class SegmentLine(val root: String, val line: Int, val span: SegmentSpan, val track: SegmentTrack? = null)

/** linkedRoots must come from authenticated origin evidence, not the visible timeline group. */
internal fun expandSegmentDelete(
    selection: SegmentSpan, lines: List<SegmentLine>, linkedRoots: Set<String>, scene: SegmentSpan? = null,
): SegmentSpan {
    if (selection.end != null && selection.end <= selection.start) throw SegmentDeleteInvalid("400")
    selection.until()
    val linked = lines.filter { it.root in linkedRoots }
    proven(linkedRoots.isNotEmpty() && linked.map { it.root }.toSet() == linkedRoots)
    proven(linked.distinctBy { it.root to it.line }.size == linked.size)
    linked.forEach { proven(it.line >= 0); it.span.until() }
    var cut = selection
    var hit = false
    do {
        val previous = cut
        for ((_, _, span, track) in linked) {
            val sampleOverlap = track != null && track.samples(span).let { line ->
                val selected = track.samples(cut)
                line.first <= selected.last && selected.first <= line.last
            }
            if (span.intersects(cut) || sampleOverlap) {
                hit = true
                cut = SegmentSpan(minOf(cut.start, span.start), maxOf(cut.until(), span.until()))
            }
        }
    } while (cut != previous)
    proven(hit)
    if (scene != null) {
        proven(scene.start <= cut.start && cut.until() <= scene.until())
        if (scene == cut) throw SegmentDeleteInvalid("whole_preview_required")
    }
    return cut
}
