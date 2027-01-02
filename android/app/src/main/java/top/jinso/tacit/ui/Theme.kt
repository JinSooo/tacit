package top.jinso.tacit.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.activity.SystemBarStyle
import androidx.activity.compose.LocalActivity
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.key
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.ThemeAccent

internal data class TacitPalette(
    val paper: Color, val raised: Color, val ink: Color, val readingBody: Color,
    val muted: Color, val faint: Color, val line: Color, val fill: Color,
    val accent: Color, val onAccent: Color, val accentContainer: Color, val attention: Color,
    val searchPaper: Color,
)

private val light = TacitPalette(
    Color(0xFFFAFAFA), Color(0xFFFFFFFF), Color(0xFF121215), Color(0xFF38383E),
    Color(0xFF616169), Color(0xFF888890), Color(0xFFE1E1E5), Color(0xFF121215).copy(alpha = .055f),
    Color(0xFFB8350B), Color.White, Color(0xFFFFECE3), Color(0xFFB11B48),
    searchPaper = Color(0xFFFFDAA8),
)
private val dark = TacitPalette(
    Color(0xFF111114), Color(0xFF1D1D21), Color(0xFFF5F5F6), Color(0xFFD4D4DA),
    Color(0xFFACACB5), Color(0xFF898992), Color(0xFF323237), Color(0xFFF5F5F6).copy(alpha = .075f),
    Color(0xFFFF8C5D), Color(0xFF111114), Color(0xFF41271F), Color(0xFFFF889F),
    searchPaper = Color(0xFF66371E),
)
private val localPalette = compositionLocalOf { light }
internal val tacitColors: TacitPalette @Composable get() = localPalette.current
internal val LocalAccent = compositionLocalOf { ThemeAccent.ULTRAMARINE }

private val caption = TextStyle(fontSize = 13.sp, lineHeight = 20.sp, fontFeatureSettings = "tnum")
private val body = caption.copy(fontSize = MobileLayout.bodySize.sp, lineHeight = 24.sp)
private val title = body.copy(fontSize = 18.sp, lineHeight = 26.sp, fontWeight = FontWeight.Medium, lineBreak = LineBreak.Heading)
private val heading = title.copy(fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.SemiBold)
internal val readingTextStyle = body.copy(lineHeight = 28.sp)
internal val timelineTitleStyle = title.copy(fontSize = MobileLayout.headingSize.sp, fontWeight = FontWeight.SemiBold)
internal val timelineSummaryStyle = readingTextStyle.copy(lineHeight = MobileLayout.readingLine.sp, lineBreak = LineBreak.Heading)
internal val dayTitleStyle = title.copy(fontWeight = FontWeight.SemiBold, fontSize = MobileLayout.daySize.sp, lineHeight = 34.sp, fontFeatureSettings = "tnum")
internal val dayOverviewStyle = title.copy(fontFamily = FontFamily.Serif, fontWeight = FontWeight.Normal, lineHeight = 30.sp)
internal val clockStyle = caption.copy(fontWeight = FontWeight.Medium, fontFeatureSettings = "lnum, tnum")
internal val timelineClockStyle = clockStyle.copy(
    fontSize = 15.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold, lineBreak = LineBreak.Heading,
    lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
)

/** An opaque word mark survives playback while leaving spelling links and glyph offsets intact. */
internal val TacitPalette.searchMark: SpanStyle get() =
    SpanStyle(color = ink, background = searchPaper)

private val tacitTypography = Typography(
    displayLarge = heading, displayMedium = heading, displaySmall = heading,
    headlineLarge = heading, headlineMedium = heading, headlineSmall = heading,
    titleLarge = title, titleMedium = title, titleSmall = body.copy(fontWeight = FontWeight.Medium),
    bodyLarge = body, bodyMedium = body, bodySmall = caption,
    labelLarge = body.copy(fontWeight = FontWeight.Medium), labelMedium = caption, labelSmall = caption,
)
private val tacitShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp), small = RoundedCornerShape(8.dp),
    medium = RoundedCornerShape(12.dp), large = RoundedCornerShape(14.dp),
    extraLarge = RoundedCornerShape(14.dp),
)

internal fun paletteFor(accent: ThemeAccent, isDark: Boolean): TacitPalette {
    val base = if (isDark) dark else light
    return when (accent) {
        ThemeAccent.ULTRAMARINE -> base
        ThemeAccent.JADE -> if (isDark) base.copy(accent = Color(0xFF7DB8A9), accentContainer = Color(0xFF21433D))
            else base.copy(accent = Color(0xFF3B7468), accentContainer = Color(0xFFE5EFEB))
        ThemeAccent.BLUE -> if (isDark) base.copy(accent = Color(0xFF91B2D8), accentContainer = Color(0xFF2B415D))
            else base.copy(accent = Color(0xFF42658B), accentContainer = Color(0xFFE4ECF4))
        ThemeAccent.PLUM -> if (isDark) base.copy(accent = Color(0xFFD0A1C0), accentContainer = Color(0xFF543A4B))
            else base.copy(accent = Color(0xFF80536E), accentContainer = Color(0xFFF3E7EF))
    }
}

/** Both windows use the same paper while the small preview turns.
 * Invert the ink once, when even the faintest labels can use either black or white.
 * Interpolate sRGB channels directly so the two surfaces reach that shade together. */
internal fun paletteAt(accent: ThemeAccent, night: Float): TacitPalette {
    val facingDark = night >= .57f
    val base = paletteFor(accent, facingDark)
    if (night <= 0f || night >= 1f) return base
    val towardMiddle = if (facingDark) (1 - night) / .43f else night / .57f
    fun fade(from: Color, to: Color, amount: Float = towardMiddle): Color = Color(
        red = from.red + (to.red - from.red) * amount,
        green = from.green + (to.green - from.green) * amount,
        blue = from.blue + (to.blue - from.blue) * amount,
    )
    val middle = Color(0xFF767676)
    val contrast = if (facingDark) Color.White else Color.Black
    val boost = (2 * towardMiddle - 1).coerceIn(0f, 1f)
    return base.copy(
        paper = fade(base.paper, middle), raised = fade(base.raised, middle),
        line = fade(base.line, middle), ink = fade(base.ink, contrast),
        muted = fade(base.muted, contrast), readingBody = fade(base.readingBody, contrast),
        accent = fade(base.accent, contrast, boost), faint = fade(base.faint, contrast, boost),
        accentContainer = fade(base.accentContainer, middle),
    )
}

/** Apply the saved appearance before the first frame and again on a live theme change. */
internal fun ComponentActivity.applyTacitBars(dark: Boolean?) {
    if (dark == null) {
        enableEdgeToEdge()
        return
    }
    val clear = android.graphics.Color.TRANSPARENT
    val bars = if (dark) SystemBarStyle.dark(clear) else SystemBarStyle.light(clear, clear)
    enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
}

/** A Material sheet owns a separate window whose bar colors otherwise only follow the system theme. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TacitSheet(
    onDismissRequest: () -> Unit, sheetState: SheetState,
    properties: ModalBottomSheetProperties = ModalBottomSheetDefaults.properties,
    readingPage: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val handle: @Composable () -> Unit = { BottomSheetDefaults.DragHandle(color = tacitColors.faint) }
    val radius = if (readingPage) 32.dp else MobileLayout.settingsRadius.dp
    ModalBottomSheet(
        onDismissRequest = onDismissRequest, sheetState = sheetState, properties = properties,
        shape = RoundedCornerShape(topStart = radius, topEnd = radius),
        containerColor = if (readingPage) tacitColors.raised else tacitColors.paper, contentColor = tacitColors.ink,
        dragHandle = if (readingPage) null else handle,
    ) {
        val view = LocalView.current
        val lightPaper = tacitColors.ink.luminance() < .5f
        LaunchedEffect(view, lightPaper) {
            val window = (view.parent as? DialogWindowProvider)?.window ?: return@LaunchedEffect
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = lightPaper
                isAppearanceLightNavigationBars = lightPaper
            }
        }
        content()
    }
}

@Composable
internal fun TacitTheme(appearance: Appearance, content: @Composable () -> Unit) {
    val systemDark = isSystemInDarkTheme()
    val target = if (appearance.mode.dark ?: systemDark) 1f else 0f
    val reduce = rememberReduceMotion()
    // A system change or a first composition starts in the final palette.
    val night = if (reduce || !feedbackEnabled) target else key(systemDark) {
        animateFloatAsState(target, tween(Motion.APPEARANCE_MIRROR_MS, easing = CubicBezierEasing(.28f, .11f, .72f, .89f)),
            label = "paper").value
    }
    val palette = paletteAt(appearance.accent, night)
    val isDark = palette.ink.luminance() > .5f
    val activity = LocalActivity.current as? ComponentActivity
    LaunchedEffect(activity, isDark) {
        activity?.applyTacitBars(isDark)
    }
    val base = if (isDark) darkColorScheme() else lightColorScheme()
    val colors = with(palette) {
        base.copy(
            primary = accent, onPrimary = onAccent, primaryContainer = accentContainer, onPrimaryContainer = ink,
            secondary = ink, onSecondary = paper, secondaryContainer = fill, onSecondaryContainer = ink,
            background = paper, onBackground = ink, surface = paper, onSurface = ink,
            surfaceVariant = raised, onSurfaceVariant = muted, outline = faint, outlineVariant = line,
            surfaceContainerLowest = paper, surfaceContainerLow = raised, surfaceContainer = paper,
            surfaceContainerHigh = raised, surfaceContainerHighest = raised, surfaceTint = paper, error = attention,
            inverseSurface = ink, inverseOnSurface = paper, inversePrimary = onAccent,
        )
    }
    CompositionLocalProvider(localPalette provides palette, LocalAccent provides appearance.accent, LocalReduceMotion provides reduce) {
        MaterialTheme(colorScheme = colors, typography = tacitTypography, shapes = tacitShapes, content = content)
    }
}
