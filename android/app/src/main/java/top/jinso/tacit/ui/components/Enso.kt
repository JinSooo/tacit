package top.jinso.tacit.ui.components

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import top.jinso.tacit.ui.LocalReduceMotion
import top.jinso.tacit.ui.Motion
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/** Canvas coordinates (y down) from collector/Sources/Collector/Viewer/IconArt.swift. */
internal object Enso {
    data class Point(val x: Double, val y: Double) {
        operator fun plus(other: Point) = Point(x + other.x, y + other.y)
        operator fun minus(other: Point) = Point(x - other.x, y - other.y)
        operator fun times(scale: Double) = Point(x * scale, y * scale)
        fun normalized(): Point {
            val length = hypot(x, y)
            return if (length == 0.0) this else Point(x / length, y / length)
        }
    }

    data class Style(val weight: Double = 1.0, val tailFloor: Double = 0.0, val dryBrush: Boolean = true)
    data class DryStreak(val at: Double, val from: Double, val to: Double, val width: Double)

    val small = Style(weight = 1.45, tailFloor = 0.3, dryBrush = false)
    val center = Point(520.0, 514.0)
    const val radius = 276.0
    const val startAngle = 124.0
    const val sweep = 344.0
    const val tilt = -9.0
    const val squash = 0.958
    val widths = listOf(0.0 to 114.0, 0.05 to 118.0, 0.16 to 108.0, 0.3 to 92.0, 0.42 to 78.0,
        0.55 to 82.0, 0.68 to 76.0, 0.8 to 58.0, 0.9 to 36.0, 1.0 to 0.0)
    val drift = listOf(0.0 to 4.0, 0.3 to 10.0, 0.6 to 4.0, 0.85 to -14.0, 1.0 to -40.0)
    val dryStreaks = listOf(DryStreak(0.44, 0.72, 0.975, 0.07), DryStreak(0.74, 0.80, 1.0, 0.055),
        DryStreak(0.22, 0.86, 0.985, 0.04))

    private const val OUTLINE_STEPS = 1100
    private const val STREAK_STEPS = 220
    private val cosTilt = cos(tilt * PI / 180)
    private val sinTilt = sin(tilt * PI / 180)
    private val length = sweep * PI / 180 * radius
    private val heaviest = widths.maxOf { it.second }

    private fun smooth(stops: List<Pair<Double, Double>>, t: Double): Double {
        for (i in 1 until stops.size) {
            val (from, a) = stops[i - 1]
            val (to, b) = stops[i]
            if (t in from..to) {
                val u = (t - from) / (to - from)
                return a + (b - a) * (u * u * (3 - 2 * u))
            }
        }
        return stops.last().second
    }

    private fun point(t: Double, offset: Double): Point {
        val angle = (startAngle + sweep * t) * PI / 180
        val r = radius + smooth(drift, t) + offset + sin(t * PI * 5 + 0.7) * (1 - t)
        val x = r * cos(angle)
        val y = r * sin(angle) * squash
        return Point(center.x + x * cosTilt - y * sinTilt, center.y + x * sinTilt + y * cosTilt)
    }

    /** The first contour is the ink outline. Later contours are the holes in the ink. */
    fun outlines(style: Style = Style(), progress: Double = 1.0): List<List<Point>> {
        val p = progress.coerceIn(0.0, 1.0)
        if (p == 0.0) return emptyList()
        fun base(t: Double) = maxOf(smooth(widths, t), heaviest * style.tailFloor) * style.weight
        val initialHalf = base(0.0) / 2
        fun half(t: Double, reach: Double, width: Double): Double {
            if (t >= reach) return width
            val remaining = (reach - t) / reach
            return width * sqrt((1 - remaining * remaining).coerceAtLeast(0.0))
        }
        val outerReach = initialHalf / length * 0.9
        val innerReach = initialHalf / length * 1.7
        val steps = maxOf(3, ceil(OUTLINE_STEPS * p).toInt())
        val outer = ArrayList<Point>(steps + 1)
        val inner = ArrayList<Point>(steps + 1)
        for (i in 0..steps) {
            val t = p * i / steps
            val width = base(t) / 2
            outer.add(point(t, half(t, outerReach, width)))
            inner.add(point(t, -half(t, innerReach, width)))
        }
        val outline = buildList {
            addAll(outer)
            if (p < 1.0) {
                val width = base(p) / 2
                val ho = half(p, outerReach, width)
                val hi = half(p, innerReach, width)
                val tipRadius = (ho + hi) / 2
                val middle = (ho - hi) / 2
                val tip = point(p, middle)
                val normal = (outer.last() - inner.last()).normalized()
                val tangent = (point(minOf(1.0, p + 0.003), middle) - tip).normalized()
                for (j in 1..13) {
                    val angle = PI * j / 14
                    add(tip + normal * (tipRadius * cos(angle)) + tangent * (0.55 * tipRadius * sin(angle)))
                }
            }
            addAll(inner.asReversed())
        }
        return buildList {
            add(outline)
            if (style.dryBrush) for (streak in dryStreaks) {
                if (streak.from >= p) continue
                val end = minOf(streak.to, p)
                val a = ArrayList<Point>(STREAK_STEPS + 1)
                val b = ArrayList<Point>(STREAK_STEPS + 1)
                for (i in 0..STREAK_STEPS) {
                    val sample = i.toDouble() / STREAK_STEPS
                    val u = if (end == streak.to) sample else sample * ((end - streak.from) / (streak.to - streak.from))
                    val t = streak.from + (streak.to - streak.from) * u
                    val profile = if (streak.to < 1) sin(PI * u).pow(0.9) else minOf(1.0, u * 2.2).pow(0.9)
                    val halfWidth = base(t) / 2
                    val inside = half(t, innerReach, halfWidth)
                    val width = half(t, outerReach, halfWidth) + inside
                    val strand = -inside + width * streak.at
                    val h = streak.width * width * profile / 2
                    a.add(point(t, strand + h))
                    b.add(point(t, strand - h))
                }
                add(a + b.asReversed())
            }
        }
    }
}

@Composable
internal fun EnsoMark(
    size: Dp,
    animated: Boolean,
    color: Color,
    delayMillis: Int = 0,
    durationMillis: Int = if (size <= 32.dp) Motion.SMALL_ENSO_MS else Motion.ENSO_MS,
) {
    val write = animated && !LocalReduceMotion.current
    val progress = remember(write) { Animatable(if (write) 0f else 1f) }
    LaunchedEffect(progress) {
        if (write) progress.animateTo(1f, tween(durationMillis, delayMillis, Motion.BrushEase))
    }
    val style = remember(size) { if (size <= 32.dp) Enso.small else Enso.Style() }
    val full = remember(style) { Enso.outlines(style) }
    Spacer(Modifier.size(size).drawWithCache {
        val outline = full.first()
        val minX = outline.minOf { it.x }
        val maxX = outline.maxOf { it.x }
        val minY = outline.minOf { it.y }
        val maxY = outline.maxOf { it.y }
        // Use the completed mark's bounds throughout the write, with the sample's 3% edge padding.
        val scale = this.size.minDimension / (1.06 * maxOf(maxX - minX, maxY - minY))
        val left = this.size.width / 2 - (minX + maxX) / 2 * scale
        val top = this.size.height / 2 - (minY + maxY) / 2 * scale
        fun Path.trace(contours: List<List<Enso.Point>>) {
            reset()
            fillType = PathFillType.EvenOdd
            for (contour in contours) {
                val first = contour.first()
                moveTo((left + first.x * scale).toFloat(), (top + first.y * scale).toFloat())
                for (i in 1 until contour.size) {
                    val point = contour[i]
                    lineTo((left + point.x * scale).toFloat(), (top + point.y * scale).toFloat())
                }
                close()
            }
        }
        val finished = Path().apply { trace(full) }
        val stroke = Path()
        onDrawBehind {
            val p = progress.value
            if (p == 1f) drawPath(finished, color)
            else if (p > 0f) {
                stroke.trace(Enso.outlines(style, p.toDouble()))
                drawPath(stroke, color)
            }
        }
    })
}
