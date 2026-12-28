package top.jinso.tacit.ui.components

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.dp
import top.jinso.tacit.ui.Motion
import top.jinso.tacit.ui.feedbackEnabled
import top.jinso.tacit.ui.feedbackProgress
import top.jinso.tacit.ui.tacitColors
import kotlin.math.PI
import kotlin.math.sin

// Start only on a rising edge. A task already under way when a page opens is the baseline.
@Composable
private fun onePass(active: Boolean, duration: Int, delay: Int = 0) =
    updateTransition(active, label = "feedback").animateFloat(
        transitionSpec = { if (targetState) tween(duration, delay, LinearEasing) else snap() },
        label = "one pass",
    ) { if (it) 1f else 0f }

/** A brief compression and smaller rebound, confined to the check, never its button or label. */
@Composable
internal fun Modifier.confirmationSettle(confirmed: Boolean, delay: Int = 0): Modifier {
    if (!feedbackEnabled) return this
    val progress = onePass(confirmed, Motion.CHECK_SETTLE_MS, delay)
    if (!confirmed) return this
    return graphicsLayer {
        val p = progress.value
        val bend = sin(2 * PI * p).toFloat() * (1f - p)
        scaleX = 1f + .10f * bend
        scaleY = 1f - .15f * bend
    }
}

/** A narrow, fading trace along the existing model group's outline. Byte counts never restart it. */
@Composable
internal fun Modifier.preparationEdge(preparing: Boolean): Modifier {
    if (!feedbackEnabled) return this
    val progress = onePass(preparing, Motion.PREPARATION_EDGE_MS)
    if (!preparing) return this
    val color = tacitColors.accent
    return drawWithCache {
        val stroke = Stroke(1.5.dp.toPx(), cap = StrokeCap.Round)
        val inset = stroke.width / 2
        val corner = CornerRadius(12.dp.toPx() - inset)
        val outline = Path().apply {
            addRoundRect(RoundRect(inset, inset, size.width - inset, size.height - inset, corner))
        }
        val perimeter = PathMeasure().apply { setPath(outline, true) }
        val part = Path()
        val trail = minOf(perimeter.length * .16f, 96.dp.toPx())
        onDrawWithContent {
            drawContent()
            val p = progress.value
            if (p <= 0f || p >= 1f) return@onDrawWithContent
            val head = (perimeter.length + trail) * p
            val start = (head - trail).coerceAtLeast(0f)
            val end = head.coerceAtMost(perimeter.length)
            part.reset()
            if (end - start > 1f && perimeter.getSegment(start, end, part, true)) {
                val brush = Brush.linearGradient(listOf(color.copy(alpha = 0f), color),
                    start = perimeter.getPosition(start), end = perimeter.getPosition(end))
                drawPath(part, brush, alpha = .8f * (end - start) / trail, style = stroke)
            }
        }
    }
}

/** A fixed slot, retargeted in place. Restoring a page or removing motion uses the actual state immediately. */
@Composable
internal fun recordingCapsule(active: Boolean, visible: Boolean = true) =
    feedbackProgress(active, Motion.enter(), "recording capsule", visible)
