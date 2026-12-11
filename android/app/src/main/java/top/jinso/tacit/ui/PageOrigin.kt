@file:OptIn(ExperimentalSharedTransitionApi::class)

package top.jinso.tacit.ui

import androidx.compose.animation.AnimatedVisibilityScope
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale

/** The layout that lets a page share an element with the page it opens. */
internal val LocalPageTransitions = staticCompositionLocalOf<SharedTransitionScope?> { null }

/** The page this content belongs to, while it comes in or goes out. */
internal val LocalPageVisibility = staticCompositionLocalOf<AnimatedVisibilityScope?> { null }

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
    return with(transitions) {
        this@pageOrigin.sharedBounds(
            rememberSharedContentState("origin-$key"), page,
            enter = fadeIn(tween(Motion.ORIGIN_MS, easing = Motion.MomentEase)),
            exit = fadeOut(tween(Motion.ORIGIN_MS, easing = Motion.MomentEase)),
            boundsTransform = { _, _ -> tween(Motion.ORIGIN_MS, easing = Motion.MomentEase) },
            resizeMode = SharedTransitionScope.ResizeMode.ScaleToBounds(ContentScale.FillWidth, Alignment.TopStart),
        )
    }
}
