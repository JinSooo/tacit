package top.jinso.tacit.ui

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
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.LineBreak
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
    Color(0xFFFAF7F0), Color(0xFFF0EDE5), Color(0xFF212629), Color(0xFF3D4143),
    Color(0xFF615F59), Color(0xFF888680), Color(0xFFDFDCD3), Color(0xFF212629).copy(alpha = .055f),
    Color(0xFF415A68), Color.White, Color(0xFFE4EAEB), Color(0xFF9D2933),
    searchPaper = Color(0xFFF1DFB1),
)
private val dark = TacitPalette(
    Color(0xFF1B1A19), Color(0xFF252422), Color(0xFFF0ECE3), Color(0xFFD5D1C9),
    Color(0xFFB3AEA5), Color(0xFF807D77), Color(0xFF403D38), Color(0xFFF0ECE3).copy(alpha = .075f),
    Color(0xFFA4BAC3), Color(0xFF1B1A19), Color(0xFF303B40), Color(0xFFE58A8F),
    searchPaper = Color(0xFF624D2D),
)
private val localPalette = staticCompositionLocalOf { light }
internal val tacitColors: TacitPalette @Composable get() = localPalette.current

private val caption = TextStyle(fontSize = 13.sp, lineHeight = 20.sp, fontFeatureSettings = "tnum")
private val body = caption.copy(fontSize = 16.sp, lineHeight = 24.sp)
private val title = body.copy(fontSize = 18.sp, lineHeight = 26.sp, fontWeight = FontWeight.Medium, lineBreak = LineBreak.Heading)
private val heading = title.copy(fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.SemiBold)
internal val readingTextStyle = body.copy(lineHeight = 28.sp)
private val shortTextStyle = readingTextStyle.copy(lineBreak = LineBreak.Heading)
/** Avoid a single word on a line by itself in a short quotation. Long transcripts keep normal paragraph layout. */
internal fun readingStyle(text: CharSequence) = if (text.length <= 80) shortTextStyle else readingTextStyle
internal val dayTitleStyle = title.copy(fontFamily = FontFamily.Serif, fontSize = 32.sp, lineHeight = 40.sp)
internal val dayOverviewStyle = title.copy(fontFamily = FontFamily.Serif, fontWeight = FontWeight.Normal, lineHeight = 30.sp)
internal val clockStyle = caption.copy(fontFamily = FontFamily.Serif, fontFeatureSettings = "lnum, tnum")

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
    content: @Composable ColumnScope.() -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onDismissRequest, sheetState = sheetState, properties = properties,
        shape = RoundedCornerShape(topStart = 14.dp, topEnd = 14.dp),
        containerColor = tacitColors.paper, contentColor = tacitColors.ink,
        dragHandle = { BottomSheetDefaults.DragHandle(color = tacitColors.faint) },
    ) {
        val view = LocalView.current
        val lightPaper = tacitColors.paper.luminance() > .5f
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
    val isDark = appearance.mode.dark ?: isSystemInDarkTheme()
    val palette = paletteFor(appearance.accent, isDark)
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
    CompositionLocalProvider(localPalette provides palette, LocalReduceMotion provides rememberReduceMotion()) {
        MaterialTheme(colorScheme = colors, typography = tacitTypography, shapes = tacitShapes, content = content)
    }
}
