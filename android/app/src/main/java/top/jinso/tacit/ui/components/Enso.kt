package top.jinso.tacit.ui.components

import androidx.compose.animation.core.LinearEasing
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.center
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Matrix
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.ui.Motion
import top.jinso.tacit.ui.at
import top.jinso.tacit.ui.feedbackEnabled
import kotlin.math.sqrt

/** Same control points as the mark in IconArt.swift, in a 100-unit square. */
internal object Enso {
    val curves = listOf(
        intArrayOf(40, 81),
        intArrayOf(40, 86, 36, 89, 31, 86),
        intArrayOf(19, 82, 10, 66, 10, 49),
        intArrayOf(10, 27, 28, 10, 50, 10),
        intArrayOf(72, 10, 90, 27, 90, 49),
        intArrayOf(90, 71, 73, 88, 52, 89),
        intArrayOf(64, 83, 75, 71, 75, 56),
        intArrayOf(75, 40, 63, 29, 50, 29),
        intArrayOf(36, 29, 25, 40, 25, 53),
        intArrayOf(25, 63, 31, 70, 36, 74),
        intArrayOf(39, 76, 40, 78, 40, 81),
    )
    const val NIB = 26
    val spine = listOf(
        intArrayOf(35, 78),
        intArrayOf(25, 74, 18, 63, 18, 51),
        intArrayOf(18, 33, 32, 20, 50, 20),
        intArrayOf(68, 20, 82, 32, 82, 52),
        intArrayOf(82, 70, 69, 83, 52, 89),
    )
    val landing = Offset(spine.first()[0].toFloat(), spine.first()[1].toFloat())
    val viewBox = Rect(8f, 7.5f, 92f, 91.5f)
}

/** Trace the two ends with one sweep. Cache the shape, moving only the clip and the drops. */
@Composable
internal fun PairingEnso(color: Color, elapsed: () -> Float) {
    val animate = feedbackEnabled
    val wave = stringResource(R.string.tacit_etch)
    Spacer(Modifier.size(60.dp).drawWithCache {
        val scale = size.minDimension / Enso.viewBox.width
        val origin = size.center - Enso.viewBox.center * scale
        val landing = origin + Enso.landing * scale
        fun contour(points: List<IntArray>) = Path().apply {
            fun x(n: Int) = origin.x + n * scale
            fun y(n: Int) = origin.y + n * scale
            val start = points.first()
            moveTo(x(start[0]), y(start[1]))
            for (c in points.drop(1)) cubicTo(x(c[0]), y(c[1]), x(c[2]), y(c[3]), x(c[4]), y(c[5]))
        }
        val cuts = PathParser().parsePathString(wave).toPath().apply {
            transform(Matrix().apply { scale(scale, scale) })
        }
        val finished = contour(Enso.curves).apply {
            close()
            fillType = PathFillType.EvenOdd
            addPath(cuts, origin)
        }
        val pen = PathMeasure().apply { setPath(contour(Enso.spine), false) }
        val mask = Path()
        val bridge = Path()
        onDrawBehind {
            val time = if (animate) elapsed() else Float.MAX_VALUE
            val p = Motion.BrushEase.at(time, Motion.PAIR_ENSO_DELAY_MS, Motion.PAIR_ENSO_MS)
            val merge = LinearEasing.at(time, Motion.PAIR_DROP_DELAY_MS, Motion.PAIR_DROP_MS)
            if (merge < 1f) mergingDrops(landing, bridge, color, merge)
            if (p == 1f) drawPath(finished, color)
            else if (p > 0f) {
                mask.reset()
                pen.getSegment(0f, p * pen.length, mask, true)
                val width = Enso.NIB * scale * sqrt(p / .08f).coerceAtMost(1f)
                clipPath(finished) {
                    drawPath(mask, color, style = Stroke(width, cap = StrokeCap.Round, join = StrokeJoin.Round))
                }
            }
            val release = LinearEasing.at(time, Motion.PAIR_ENSO_DELAY_MS, Motion.INK_SPECK_MS)
            if (release > 0f && release < 1f) disperseInk(landing, color, release, 1.6f)
        }
    })
}

/** Join two circular lobes with a curved neck as the smaller drop reaches the brush. */
private fun DrawScope.mergingDrops(landing: Offset, neck: Path, color: Color, progress: Float) {
    val u = size.minDimension
    val approach = Motion.StandardEasing.transform((progress / .82f).coerceAtMost(1f))
    val distance = u * .42f * (1f - approach)
    val absorbed = ((progress - .76f) / .24f).coerceIn(0f, 1f)
    val a = u * (.062f + .022f * approach) * (1f - absorbed)
    val b = u * .051f
    translate(landing.x, landing.y) {
        rotate(-40f, Offset.Zero) {
            drawCircle(color, a, Offset.Zero)
            if (absorbed > 0f || distance <= a - b) return@rotate
            drawCircle(color, b, Offset(distance, 0f))
            val join = (2.2f - distance / (a + b)).coerceIn(0f, 1f)
            if (join > 0f) {
                val y = -a * join
                val end = -b * join
                neck.reset()
                neck.moveTo(0f, y)
                neck.cubicTo(distance * .52f, y, distance * .48f, end, distance, end)
                neck.lineTo(distance, -end)
                neck.cubicTo(distance * .48f, -end, distance * .52f, -y, 0f, -y)
                neck.close()
                drawPath(neck, color)
            }
        }
    }
}

/** Three fixed flecks stay clear of the clock to the right. No sampled text, bitmaps or particle loop. */
internal fun DrawScope.disperseInk(origin: Offset, color: Color, progress: Float, scale: Float = 1f) {
    val travel = Motion.InkRippleEase.transform(progress)
    val opacity = (progress * 6f).coerceAtMost(1f) * (1f - progress)
    val unit = density * scale
    fun dot(x: Float, y: Float, radius: Float) {
        drawCircle(color, radius * unit * (1f - .65f * progress),
            origin + Offset(x, y) * (unit * (.36f + .64f * travel)), alpha = opacity)
    }
    dot(-9f, -5f, 1.12f)
    dot(-6f, 8f, .85f)
    dot(3f, -10f, .76f)
}
