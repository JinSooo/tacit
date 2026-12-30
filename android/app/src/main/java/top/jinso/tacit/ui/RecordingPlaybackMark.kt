package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

/** Shared by the recording list and sentence player. The parent owns the hit target. */
@Composable
internal fun RecordingPlaybackMark(playing: Boolean, label: String, enabled: Boolean = true) {
    val colors = tacitColors
    val disc = if (playing) colors.accent else colors.fill
    val glyph = when {
        playing -> colors.onAccent
        enabled -> colors.readingBody
        else -> colors.muted
    }
    val scale = LocalDensity.current.fontScale.coerceIn(1f, 1.35f)
    Spacer(Modifier.size(30.dp * scale).semantics { contentDescription = label }.drawWithCache {
        val d = size.minDimension
        val play = Path().apply {
            // The extra space on the left optically centers the triangle.
            moveTo(.39f * d, .31f * d)
            quadraticTo(.39f * d, .26f * d, .44f * d, .29f * d)
            lineTo(.74f * d, .47f * d)
            quadraticTo(.79f * d, .50f * d, .74f * d, .53f * d)
            lineTo(.44f * d, .71f * d)
            quadraticTo(.39f * d, .74f * d, .39f * d, .69f * d)
            close()
        }
        onDrawBehind {
            drawCircle(disc)
            if (playing) {
                drawRoundRect(glyph, Offset(.32f * d, .32f * d), Size(.36f * d, .36f * d), CornerRadius(.06f * d))
            } else drawPath(play, glyph)
        }
    })
}
