package top.jinso.tacit.ui

import top.jinso.tacit.ui.components.PhIcons

import androidx.activity.compose.LocalActivity
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.material3.Icon
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.delay
import top.jinso.tacit.R
import kotlin.math.PI
import kotlin.math.cos

/**
 * Shared tempos with the Mac (Motion.swift) and the site. Only a small confirmation can overshoot.
 *
 * - quick: press release, small icon or text swaps, arrow turns, colour changes.
 * - standard: opening and closing, notices coming and going, loading → content, draft → summary.
 * - page: pushing into a page and coming back, changing the day.
 */
internal object Motion {
    val EmphasizedDecelerate = CubicBezierEasing(0.05f, 0.7f, 0.1f, 1f)
    val EmphasizedAccelerate = CubicBezierEasing(0.3f, 0f, 0.8f, 0.15f)
    val StandardEasing = CubicBezierEasing(0.2f, 0f, 0f, 1f)

    const val QUICK_MS = 150
    const val ENTER_MS = 250
    const val EXIT_MS = 200
    const val PAGE_PUSH_MS = 320
    const val PAGE_RETURN_MS = 260
    const val PAGE_LEAVE_MS = 200
    // Keep the opening frames gentle and settle the heading before the
    // incoming source and clock become legible, even from the last visible row.
    val OriginEase = CubicBezierEasing(0.34f, 0.78f, 0.18f, 1f)
    const val ORIGIN_MS = 186
    const val ORIGIN_LIFT_DELAY_MS = 48
    private const val ORIGIN_NAVIGATION_MS = 80
    private const val ORIGIN_LIST_MS = 132
    // Copy turns into a check drawn in the accent, then back to copy.
    const val COPY_CHECK_MS = 200
    const val COPY_CHECK_DELAY_MS = 50
    const val COPY_REVERT_MS = 1500L

    const val CHECK_SETTLE_MS = 180
    const val PREPARATION_EDGE_MS = 680
    const val APPEARANCE_MIRROR_MS = 280

    const val PAIR_SUCCESS_IN_DELAY_MS = 60
    const val PAIR_SUCCESS_IN_MS = 200
    const val PAIR_DROP_DELAY_MS = 100
    const val PAIR_DROP_MS = 300
    const val PAIR_ENSO_DELAY_MS = 320
    const val PAIR_ENSO_MS = 840
    const val PAIR_TITLE_DELAY_MS = 820
    const val PAIR_NAME_DELAY_MS = 940
    const val PAIR_TEXT_MS = 340
    const val PAIR_SUCCESS_OUT_DELAY_MS = 2700
    const val PAIR_SUCCESS_OUT_MS = 200
    const val PAIR_CONNECTED_DELAY_MS = 2800
    const val PAIR_CONNECTED_MS = 260

    const val INK_FILL_MS = 440
    const val INK_DRY_MS = 300
    const val INK_RING_OUT_DELAY_MS = 260
    const val INK_RING_OUT_MS = 260
    const val INK_RIPPLE_DELAY_MS = 60
    const val INK_RIPPLE_MS = 900
    const val INK_SPECK_DELAY_MS = 140
    const val INK_SPECK_MS = 490
    const val INK_TEXT_OUT_MS = 140
    const val INK_TITLE_DELAY_MS = 120
    const val INK_DESCRIPTION_DELAY_MS = 190
    const val INK_TEXT_IN_MS = 480

    const val OVERVIEW_OLD_OUT_MS = 120
    const val OVERVIEW_LINE_STAGGER_MS = 170
    const val OVERVIEW_SWEEP_MS = 430
    const val OVERVIEW_SETTLE_MS = 360

    val MomentEase = CubicBezierEasing(0.2f, 0.7f, 0.2f, 1f)
    val MomentEaseIn = CubicBezierEasing(0.42f, 0f, 1f, 1f)
    val MomentEaseOut = CubicBezierEasing(0f, 0f, 0.58f, 1f)
    val InkFillEase = CubicBezierEasing(0.25f, 0.7f, 0.3f, 1f)
    val InkRippleEase = CubicBezierEasing(0.15f, 0.6f, 0.3f, 1f)
    val BrushEase = Easing(::brushEase)

    /** Local reads are usually instant; a loading mark waits this long so fast reads show nothing at all. */
    const val LOADING_DELAY_MS = 300L

    fun <T> quick(): FiniteAnimationSpec<T> = tween(QUICK_MS, easing = StandardEasing)

    /** Something appearing or opening. */
    fun <T> enter(): FiniteAnimationSpec<T> = tween(ENTER_MS, easing = EmphasizedDecelerate)

    // Text on either side of a disclosure needs a slower first frame than a page pushing in.
    fun unfold(open: Boolean): FiniteAnimationSpec<IntSize> =
        tween(if (open) ENTER_MS else EXIT_MS, easing = FastOutSlowInEasing)

    /** Something leaving or closing; a fifth quicker than it came. */
    fun <T> exit(): FiniteAnimationSpec<T> = tween(EXIT_MS, easing = EmphasizedAccelerate)

    fun <T> pagePush(): FiniteAnimationSpec<T> = tween(PAGE_PUSH_MS, easing = EmphasizedDecelerate)
    fun <T> pageReturn(): FiniteAnimationSpec<T> = tween(PAGE_RETURN_MS, easing = EmphasizedDecelerate)
    fun <T> pageLeave(): FiniteAnimationSpec<T> = tween(PAGE_LEAVE_MS, easing = EmphasizedAccelerate)

    // Always travel through paper, even when reversing from a partially visible page.
    fun readingInk(duration: Int, opening: Boolean): FiniteAnimationSpec<Float> = keyframes {
        durationMillis = duration
        0f at ORIGIN_LIFT_DELAY_MS
        0f at (if (opening) ORIGIN_NAVIGATION_MS else ORIGIN_LIST_MS) using MomentEaseOut
    }

    // Fade in the body over the middle part of the toolbar's reveal. Both
    // sample the same animation, including when the user reverses it.
    fun readingBodyAlpha(ink: Float) = ((ink - .31f) / .38f).coerceIn(0f, 1f)

    /** Follows a value polled every 250 ms (download progress) so the bar moves instead of stepping. */
    fun <T> polled(): FiniteAnimationSpec<T> = tween(ENTER_MS, easing = LinearEasing)
}

internal fun brushEase(x: Float): Float {
    val land = 0.1f
    if (x <= land) {
        val remaining = 1 - x / land
        return 0.03f * (1 - remaining * remaining)
    }
    val u = (x - land) / (1 - land)
    return 0.03f + 0.97f * ((1 - cos(PI * u)) / 2).toFloat()
}

internal fun Easing.at(elapsed: Float, delayMs: Int, durationMs: Int): Float =
    transform(((elapsed - delayMs) / durationMs).coerceIn(0f, 1f))

@Composable
internal fun rememberMomentPageVisible(): Boolean {
    val lifecycle = (LocalActivity.current as? LifecycleOwner)?.lifecycle ?: return false
    val state by lifecycle.currentStateFlow.collectAsState()
    return state.isAtLeast(Lifecycle.State.RESUMED) && LocalContentActive.current
}

/**
 * True when the system's animator duration scale is 0 ("Remove animations"). Compose already drops durations to
 * zero then; Tacit additionally leaves out every slide and turn so that only fades or instant cuts remain.
 */
internal val LocalReduceMotion = compositionLocalOf { false }

/** Decorative parts never delay the state change. Keyboard navigation and an outgoing page stay still. */
internal val feedbackEnabled: Boolean
    @Composable get() = !LocalReduceMotion.current && LocalContentActive.current &&
        LocalInputModeManager.current.inputMode != InputMode.Keyboard

/** A zero-duration animator can still lag by one frame. An inactive mark reads the new value directly. */
@Composable
internal fun feedbackProgress(
    active: Boolean, spec: FiniteAnimationSpec<Float>, label: String, visible: Boolean = true,
): State<Float> {
    val target = if (active) 1f else 0f
    return if (visible && feedbackEnabled) animateFloatAsState(target, spec, label = label)
    else rememberUpdatedState(target)
}

@Composable
internal fun rememberReduceMotion(): Boolean {
    val resolver = LocalContext.current.applicationContext.contentResolver
    fun read() = Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    var reduce by remember(resolver) { mutableStateOf(read()) }
    DisposableEffect(resolver) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) { reduce = read() }
        }
        resolver.registerContentObserver(Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), false, observer)
        onDispose { resolver.unregisterContentObserver(observer) }
    }
    return reduce
}

internal fun fadeOnly() = ContentTransform(fadeIn(Motion.enter()), fadeOut(Motion.exit()), sizeTransform = null)

/** Same depth (or reduced motion) just fades; deeper pushes in from the right, back slides the top page away. */
internal fun pageTransform(from: Int, to: Int, reduce: Boolean): ContentTransform = when {
    reduce || from == to -> fadeOnly()
    to > from -> ContentTransform(
        slideInHorizontally(Motion.pagePush()) { it * 16 / 100 } + fadeIn(Motion.pagePush()),
        slideOutHorizontally(Motion.pageLeave()) { -it * 6 / 100 } + fadeOut(Motion.pageLeave()),
        targetContentZIndex = 1f, sizeTransform = null,
    )
    // The page being left stays on top and slides off, uncovering the one beneath.
    else -> ContentTransform(
        slideInHorizontally(Motion.pageReturn()) { -it * 6 / 100 } + fadeIn(Motion.pageReturn()),
        slideOutHorizontally(Motion.pageLeave()) { it * 16 / 100 } + fadeOut(Motion.pageLeave()),
        targetContentZIndex = -1f, sizeTransform = null,
    )
}

// Release the old figures before the next set reaches full contrast. Only the date rolls.
private fun dayIn() = fadeIn(tween(Motion.QUICK_MS, delayMillis = Motion.QUICK_MS / 3, easing = Motion.EmphasizedDecelerate))
private fun dayOut() = fadeOut(tween(Motion.QUICK_MS / 2, easing = Motion.MomentEaseOut))

internal fun dayFade() = ContentTransform(dayIn(), dayOut(), sizeTransform = null)

/** The small date beside the calendar trigger rolls a fraction of a line while the day fades in place. */
internal fun dateRoll(later: Boolean, animate: Boolean): ContentTransform {
    if (!animate) return ContentTransform(EnterTransition.None, ExitTransition.None, sizeTransform = null)
    val sign = if (later) 1 else -1
    return ContentTransform(
        slideInVertically(Motion.enter()) { sign * it / 4 } + dayIn(),
        slideOutVertically(Motion.quick()) { -sign * it / 4 } + dayOut(),
        sizeTransform = null,
    )
}

/** Small horizontal slide between calendar months. */
internal fun dayTransform(later: Boolean, shiftIn: Int, shiftOut: Int, reduce: Boolean): ContentTransform {
    if (reduce) return fadeOnly()
    val sign = if (later) 1 else -1
    return ContentTransform(
        slideInHorizontally(Motion.pagePush()) { sign * shiftIn } + fadeIn(Motion.pagePush()),
        slideOutHorizontally(Motion.pageLeave()) { -sign * shiftOut } + fadeOut(Motion.pageLeave()),
        sizeTransform = null,
    )
}

/** Let the new transcript settle with the switch. Never keep the previous words over it, even for one frame. */
@Composable
internal fun Modifier.transcriptInk(original: Boolean): Modifier {
    if (!feedbackEnabled) return this
    val paper = tacitColors.paper
    val fraction = feedbackProgress(original, Motion.quick(), "transcriptInk")
    return remember(this, original, paper, fraction) {
        drawWithContent {
            drawContent()
            val remaining = if (original) 1f - fraction.value else fraction.value
            if (remaining > 0f) drawRect(paper, alpha = remaining * .28f)
        }
    }
}

/** Only the paper next to the hinge turns. Never put a transcript, a list or a text field in a rotating layer. */
@Composable
internal fun Reveal(
    visible: Boolean, modifier: Modifier = Modifier, resize: Boolean = false, content: @Composable ColumnScope.() -> Unit,
) {
    val animate = feedbackEnabled
    AnimatedVisibility(
        visible, modifier,
        enter = when {
            !animate -> EnterTransition.None
            resize -> fadeIn(Motion.enter()) + expandVertically(Motion.unfold(true), Alignment.Top)
            else -> fadeIn(Motion.enter())
        },
        exit = when {
            !animate -> ExitTransition.None
            resize -> fadeOut(Motion.quick()) + shrinkVertically(Motion.unfold(false), Alignment.Top)
            else -> fadeOut(Motion.exit())
        },
        label = "reveal",
    ) {
        val fold by transition.animateFloat(
            transitionSpec = {
                when {
                    !animate -> snap()
                    targetState == EnterExitState.Visible -> tween(Motion.ENTER_MS, easing = Motion.StandardEasing)
                    else -> Motion.exit()
                }
            }, label = "paper hinge",
        ) { if (it == EnterExitState.Visible) 0f else 1f }
        Box {
            Column(content = content)
            if (animate && transition.currentState != transition.targetState) {
                val ink = tacitColors.ink
                Spacer(Modifier.matchParentSize().wrapContentHeight(Alignment.Top).height(28.dp)
                    .graphicsLayer {
                        transformOrigin = TransformOrigin(.5f, 0f)
                        cameraDistance = 160.dp.toPx()
                        rotationX = -72f * fold
                        alpha = 4f * fold * (1f - fold)
                    }.drawWithCache {
                        val crease = Brush.verticalGradient(listOf(
                            ink.copy(alpha = .12f), ink.copy(alpha = .04f), ink.copy(alpha = 0f),
                        ))
                        onDrawBehind { drawRect(crease) }
                    })
            }
        }
    }
}

/** Something that appears in place without moving anything else (a button at the end of a row). */
@Composable
internal fun FadeVisibility(visible: Boolean, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    AnimatedVisibility(visible, modifier, enter = fadeIn(Motion.enter()), exit = fadeOut(Motion.exit()), label = "fade") {
        content()
    }
}

/** Swaps one piece of content for the next in place, with the height following smoothly. */
@Composable
internal fun <T> CrossSwap(target: T, modifier: Modifier = Modifier, content: @Composable (T) -> Unit) {
    AnimatedContent(
        target, modifier,
        transitionSpec = {
            ContentTransform(fadeIn(Motion.enter()), fadeOut(Motion.exit()),
                sizeTransform = SizeTransform { _, _ -> Motion.enter<IntSize>() })
        },
        label = "swap",
    ) { content(it) }
}

/**
 * False inside content that is animating out (a page being left, the loading side of a cross-fade that already
 * finished). Back handling, taps and delayed loading marks only act while their content is still the current one.
 */
internal val LocalContentActive = compositionLocalOf { true }

@Composable
internal fun ActiveScope(active: Boolean, content: @Composable () -> Unit) {
    val parent = LocalContentActive.current
    CompositionLocalProvider(LocalContentActive provides (parent && active), content = content)
}

/** Loading → content as a cross-fade; the loading side is usually invisible because [DelayedAppearance] waits. */
@Composable
internal fun LoadCrossfade(loading: Boolean, modifier: Modifier = Modifier, content: @Composable (loading: Boolean) -> Unit) {
    Crossfade(loading, modifier, animationSpec = Motion.enter(), label = "load") { branch ->
        ActiveScope(branch == loading) { content(branch) }
    }
}

/**
 * Fades its content in only once a wait is noticeable, so quick local reads flash nothing. If the wait ends first
 * (the content is no longer active), it never appears at all.
 */
@Composable
internal fun DelayedAppearance(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val active = LocalContentActive.current
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(active) {
        if (active && !shown) {
            delay(Motion.LOADING_DELAY_MS)
            shown = true
        }
    }
    val alpha by animateFloatAsState(if (shown && active) 1f else 0f, Motion.enter(), label = "delayed")
    Box(modifier.graphicsLayer { this.alpha = alpha }) { content() }
}

@Composable
internal fun Modifier.disclosureState(expanded: Boolean): Modifier {
    val state = uiStrings().text(if (expanded) R.string.minor_items_expanded else R.string.minor_items_collapsed)
    return semantics { stateDescription = state }
}

/** A single turning chevron. Only actual groups have one or two fine paper edges beneath it. */
@Composable
internal fun ExpandChevron(expanded: Boolean, tint: Color, modifier: Modifier = Modifier.size(16.dp), count: Int = 1) {
    val turn by feedbackProgress(expanded, Motion.quick(), "chevron")
    val paper = if (count < 2) modifier else modifier.drawWithCache {
        val stroke = Stroke(1.dp.toPx(), cap = StrokeCap.Round)
        val edge = Path()
        onDrawBehind {
            val closed = 1f - turn
            if (closed <= 0f) return@onDrawBehind
            for (layer in 1..minOf(2, count - 1)) {
                val inset = (layer + 1).dp.toPx()
                val y = size.height * .6f + layer * 2.5.dp.toPx() * closed
                val lip = 1.5.dp.toPx() * closed
                edge.reset()
                edge.moveTo(inset, y)
                edge.lineTo(size.width - inset - lip, y)
                edge.quadraticTo(size.width - inset, y, size.width - inset, y - lip)
                drawPath(edge, tint, alpha = closed * if (layer == 1) .60f else .36f, style = stroke)
            }
        }
    }
    Icon(PhIcons.Down, null, paper.graphicsLayer {
        rotationZ = turn * 180f
        if (count > 1) translationY = -2.dp.toPx() * (1f - turn)
    }, tint = tint)
}

/**
 * The last non-null value, so content that is animating out still has something to show after its state has
 * already moved on (a page being left).
 */
@Composable
internal fun <T : Any> rememberLatest(value: T?): T? {
    val holder = remember { arrayOfNulls<Any>(1) }
    if (value != null) holder[0] = value
    @Suppress("UNCHECKED_CAST")
    return holder[0] as T?
}
