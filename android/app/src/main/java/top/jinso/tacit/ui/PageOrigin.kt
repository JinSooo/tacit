@file:OptIn(ExperimentalSharedTransitionApi::class)

package top.jinso.tacit.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentScope
import androidx.compose.animation.AnimatedVisibilityScope
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionLayout
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.State
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale

/** The layout that lets a page share an element with the page it opens. */
internal val LocalPageTransitions = staticCompositionLocalOf<SharedTransitionScope?> { null }

/** The page this content belongs to, while it comes in or goes out. */
internal val LocalPageVisibility = staticCompositionLocalOf<AnimatedVisibilityScope?> { null }

private val LocalDetailInk = staticCompositionLocalOf<State<Float>?> { null }

private val PageKind.reader get() = timeline || this == PageKind.CONVERSATION
private val PageKind.list get() = this == PageKind.HOME || this == PageKind.SEARCH

/** One position for both pages. An interrupted pair of independent fades can show both texts at once. */
@Composable
internal fun PageStack(current: Page, content: @Composable AnimatedContentScope.(Page) -> Unit) {
    val reduce = LocalReduceMotion.current
    val pages = updateTransition(current, label = "page")
    val previous = pages.segment.initialState
    val from = previous.kind
    val to = current.kind
    val reading = (from.list && to.reader) || (from.reader && to.list)
    val lift = reading && !reduce && (from == PageKind.TIMELINE || to == PageKind.TIMELINE)
    val duration = when {
        !lift -> Motion.QUICK_MS
        to.reader -> Motion.PAGE_PUSH_MS
        else -> Motion.PAGE_RETURN_MS
    }
    // Signed opacity. Re-target from the actual frame, with the same paper interval on every reversal.
    val ink = animateFloatAsState(
        targetValue = if (current.kind.reader) 1f else -1f,
        animationSpec = when {
            !reading -> snap()
            lift -> Motion.readingInk(duration, opening = to.reader)
            else -> Motion.quick()
        },
        label = "reading ink",
    )

    SharedTransitionLayout {
        val shared = this
        CompositionLocalProvider(LocalPageTransitions provides shared) {
            pages.AnimatedContent(transitionSpec = {
                // Retain both layouts for the title's return. Only the shared ink value fades their text.
                if (reading) ContentTransform(EnterTransition.None, fadeOut(snap(duration)), sizeTransform = null)
                else pageTransform(initialState.kind.depth, targetState.kind.depth, reduce)
            }) { page ->
                val layer = if (!reading) Modifier else Modifier.graphicsLayer {
                    val opacity = if (page.kind.reader) ink.value else -ink.value
                    // Without a matching title keep the outgoing or incoming page legible through the cut.
                    alpha = when {
                        page != current && page != previous -> 0f
                        opacity < 0f || (opacity == 0f && page != current) -> 0f
                        lift && shared.isTransitionActive -> opacity
                        else -> .6f + .4f * opacity
                    }
                }
                val detailInk = if (lift && page.kind == PageKind.TIMELINE) ink else null
                CompositionLocalProvider(LocalPageVisibility provides this, LocalDetailInk provides detailInk) {
                    Box(layer) { content(page) }
                }
            }
        }
    }
}

/**
 * The back button can appear while the shared heading is still in flight.
 * Fade in the reading column at the tail of that same movement, so source
 * names and times never meet the heading, even on a fast reversal.
 */
@Composable
internal fun Modifier.timelineDetailBody(): Modifier {
    val ink = LocalDetailInk.current ?: return this
    val shared = LocalPageTransitions.current ?: return this
    return graphicsLayer {
        alpha = if (shared.isTransitionActive) Motion.readingBodyAlpha(ink.value) else 1f
    }
}

/**
 * Where a page came from: a timeline row's title moves up to become the title of the page it opens, and goes back
 * down to its row when you return. Both ends carry the same [key]. Text scales rather than reflows; reduced motion
 * leaves only the page fade.
 */
@Composable
internal fun Modifier.pageOrigin(key: String): Modifier {
    val transitions = LocalPageTransitions.current ?: return this
    val page = LocalPageVisibility.current ?: return this
    if (LocalReduceMotion.current) return this
    val paper = tacitColors.paper
    return with(transitions) {
        val origin = rememberSharedContentState("origin-$key")
        this@pageOrigin.sharedBounds(
            origin, page,
            enter = EnterTransition.None, exit = ExitTransition.None,
            boundsTransform = { _, _ ->
                tween(Motion.ORIGIN_MS - Motion.ORIGIN_LIFT_DELAY_MS, Motion.ORIGIN_LIFT_DELAY_MS, Motion.OriginEase)
            },
            resizeMode = SharedTransitionScope.ResizeMode.ScaleToBounds(ContentScale.Fit, Alignment.TopStart),
        ).drawWithContent {
            // The overlay owns one fully opaque headline, including the paper immediately behind it.
            if (origin.isMatchFound && transitions.isTransitionActive) {
                if (page.transition.targetState != EnterExitState.Visible) return@drawWithContent
                drawRect(paper)
            }
            drawContent()
        }
    }
}
