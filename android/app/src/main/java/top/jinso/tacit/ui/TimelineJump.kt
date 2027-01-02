package top.jinso.tacit.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.Saver
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.launch

internal const val TIMELINE_RULER = "activity-strip"

@Stable
internal class TimelineJump(previous: String? = null) {
    // Keep the split at the same item on return from detail, without
    // replaying the jump or its highlight.
    companion object {
        val saver = Saver<TimelineJump, String>(save = { it.key }, restore = { TimelineJump(it) })
    }

    var key by mutableStateOf(previous)
        private set
    private var request by mutableIntStateOf(0)
    private val highlight = Animatable(0f)

    fun select(key: String) {
        this.key = key
        request++
    }

    @Composable
    fun Land(list: LazyListState, runs: List<List<TimelineLine>>, reduceMotion: Boolean) {
        val selected = key?.takeIf { request != 0 } ?: return
        val currentRuns by rememberUpdatedState(runs)
        LaunchedEffect(request) {
            val layout = list.layoutInfo
            val header = layout.visibleItemsInfo.find { it.key == TIMELINE_RULER } ?: return@LaunchedEffect
            val target = runs.indexOfFirst { it.first().key == selected }
            if (target < 0) return@LaunchedEffect
            val offset = layout.viewportSize.height * MobileLayout.anchorPercent / 100
            val index = header.index + 1 + target
            list.requestScrollToItem(index, -offset)
            highlight.snapTo(1f)
            // With a negative offset Compose anchors the preceding item.
            // A late layout can move the target past either viewport edge.
            // Follow it only during landing, never after a drag or sync.
            val align = launch {
                snapshotFlow {
                    if (list.isScrollInProgress || currentRuns !== runs) null else list.layoutInfo
                }.takeWhile { it != null }.collect { info ->
                    if (info == null || info === layout || info.visibleItemsInfo.isEmpty()) return@collect
                    val visible = info.visibleItemsInfo
                    val row = visible.find { it.index == index }
                    if (row != null && row.key != selected) return@collect
                    val above = if (row == null) visible.first().index > index else row.offset < offset - 1
                    val below = if (row == null) visible.last().index < index else row.offset > offset + 1
                    if ((above && list.canScrollBackward) || (below && list.canScrollForward)) {
                        list.requestScrollToItem(index, -offset)
                    }
                }
            }
            delay(900)
            align.cancel()
            if (reduceMotion) highlight.snapTo(0f) else highlight.animateTo(0f, tween(270))
        }
    }

    val opacity: Float get() = highlight.value
}

@Composable
internal fun Modifier.markTimelineDestination(jump: TimelineJump, row: String): Modifier {
    if (row != jump.key) return this
    val color = tacitColors.accent
    return drawBehind {
        if (jump.opacity > 0) drawRoundRect(color, cornerRadius = CornerRadius(12.dp.toPx()),
            alpha = jump.opacity * .10f)
    }
}
