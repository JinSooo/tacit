package top.jinso.tacit.ui.components

import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.dp
import top.jinso.tacit.ui.Motion
import top.jinso.tacit.ui.feedbackProgress
import top.jinso.tacit.ui.tacitColors

/**
 * 复制按钮的图标（docs/ui.md 第 4 节「复制」）：点了以后两张纸淡出，对勾用主题色一笔描出来；调用方 1.5 秒后把 [copied] 改回。
 * 关闭系统动画时直接换。
 */
@Composable
internal fun CopyCheckIcon(copied: Boolean, contentDescription: String?) {
    val paper by feedbackProgress(!copied, Motion.quick(), "copy-paper")
    val check by feedbackProgress(copied, if (copied) {
        tween(Motion.COPY_CHECK_MS, delayMillis = Motion.COPY_CHECK_DELAY_MS, easing = Motion.MomentEase)
    } else Motion.quick(), "copy-check")
    val accent = tacitColors.accent
    Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
        Icon(PhIcons.Copy, contentDescription, Modifier.graphicsLayer {
            alpha = paper
            scaleX = .8f + .2f * paper
            scaleY = scaleX
        })
        Spacer(Modifier.size(24.dp).confirmationSettle(copied, Motion.COPY_CHECK_MS).drawWithCache {
            val u = size.width / 24
            val path = Path().apply { moveTo(5 * u, 12.5f * u); lineTo(9.5f * u, 17 * u); lineTo(19 * u, 7.5f * u) }
            val measure = PathMeasure().apply { setPath(path, false) }
            val stroke = Stroke(width = 2 * u, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val drawn = Path()
            onDrawBehind {
                if (check <= 0f) return@onDrawBehind
                drawn.reset()
                measure.getSegment(0f, measure.length * check, drawn, true)
                drawPath(drawn, accent, style = stroke)
            }
        })
    }
}

