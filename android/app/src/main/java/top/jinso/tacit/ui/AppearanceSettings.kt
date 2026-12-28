package top.jinso.tacit.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.ui.components.GroupCard
import top.jinso.tacit.ui.components.GroupTextInset
import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.SettingsRow

private val ringInset = 4.dp
private const val previewWidth = 68f
private const val previewHeight = 44f
private val maxPreviewWidth = 96.dp

private fun DisplayMode.title(): Int = when (this) {
    DisplayMode.SYSTEM -> R.string.appearance_system
    DisplayMode.LIGHT -> R.string.appearance_light
    DisplayMode.DARK -> R.string.appearance_dark
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AppearanceRow(prefs: Preferences) {
    val appearance by prefs.appearance.collectAsState()
    val strings = uiStrings()
    var showing by rememberSaveable { mutableStateOf(false) }
    SettingsRow(
        strings.text(R.string.appearance), icon = PhIcons.CircleHalf,
        value = strings.text(appearance.mode.title()),
        onClick = { showing = true },
    )
    if (!showing) return
    TacitSheet(
        onDismissRequest = { showing = false },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState())
            .padding(start = 16.dp, end = 16.dp, bottom = 16.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(strings.text(R.string.appearance), Modifier.weight(1f).padding(start = 4.dp),
                    style = MaterialTheme.typography.titleLarge)
                IconButton(onClick = { showing = false }) {
                    Icon(PhIcons.Close, strings.text(R.string.close), Modifier.size(20.dp), tint = tacitColors.muted)
                }
            }
            DisplayModeChoices(appearance, prefs::setDisplayMode)
        }
    }
}

/** Only a tap owns a mirror. No window pixels, user text or saved state take part in this transition. */
private class PaperMirror(val destination: DisplayMode, val oldPaper: TacitPalette) {
    val amount = Animatable(0f)
}

/** A change of preference can leave the paper unchanged, e.g. system light → fixed light. */
internal fun DisplayMode.changesPaperTo(next: DisplayMode, systemDark: Boolean): Boolean =
    (dark ?: systemDark) != (next.dark ?: systemDark)

@Composable
internal fun DisplayModeChoices(appearance: Appearance, choose: (DisplayMode) -> Unit) {
    val strings = uiStrings()
    val lightPreview = paletteFor(appearance.accent, isDark = false)
    val darkPreview = paletteFor(appearance.accent, isDark = true)
    val systemDark = isSystemInDarkTheme()
    val animate = feedbackEnabled
    var pending by remember(systemDark, animate) { mutableStateOf<PaperMirror?>(null) }
    val mirror = pending?.takeIf { it.destination == appearance.mode }
    LaunchedEffect(mirror) {
        if (mirror == null) return@LaunchedEffect
        mirror.amount.animateTo(1f, tween(Motion.APPEARANCE_MIRROR_MS, easing = Motion.StandardEasing))
        if (pending === mirror) pending = null
    }
    GroupCard {
        Row(
            Modifier.fillMaxWidth().drawBehind {
                if (mirror == null) return@drawBehind
                // The paper recedes to both edges. Leave ink and the selected radio ring fully opaque.
                val remaining = 1f - mirror.amount.value
                if (remaining <= 0f) return@drawBehind
                val old = mirror.oldPaper.raised.copy(alpha = .10f * remaining)
                val clear = old.copy(alpha = 0f)
                val edge = remaining * .5f
                drawRect(Brush.horizontalGradient(0f to old, edge to clear, 1f - edge to clear, 1f to old))
            }.padding(horizontal = GroupTextInset - ringInset, vertical = 16.dp).selectableGroup(),
            horizontalArrangement = Arrangement.spacedBy(16.dp - ringInset * 2),
        ) {
            DisplayMode.entries.forEach { mode ->
                DisplayModeChoice(
                    label = strings.text(mode.title()),
                    mode = mode,
                    selected = appearance.mode == mode,
                    light = lightPreview,
                    dark = darkPreview,
                    mirror = mirror?.takeIf { mode == it.destination },
                    choose = {
                        choose(mode)
                        pending = if (animate && appearance.mode.changesPaperTo(mode, systemDark)) {
                            val wasDark = appearance.mode.dark ?: systemDark
                            PaperMirror(mode, if (wasDark) darkPreview else lightPreview)
                        } else null
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun DisplayModeChoice(
    label: String,
    mode: DisplayMode,
    selected: Boolean,
    light: TacitPalette,
    dark: TacitPalette,
    mirror: PaperMirror?,
    choose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = tacitColors
    val ringShape = MaterialTheme.shapes.medium
    Column(
        modifier.heightIn(min = 48.dp).clip(ringShape)
            .selectable(selected, role = Role.RadioButton, onClick = choose)
            .semantics { contentDescription = label },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            Modifier.widthIn(max = maxPreviewWidth + ringInset * 2).fillMaxWidth()
                .then(if (selected) Modifier.border(2.dp, colors.accent, ringShape) else Modifier)
                .mirrorHighlight(mirror, ringShape)
                .padding(ringInset),
        ) {
            val shape = MaterialTheme.shapes.small
            Canvas(
                Modifier.fillMaxWidth().aspectRatio(previewWidth / previewHeight)
                    .clip(shape).border(0.5.dp, colors.ink.copy(alpha = 0.16f), shape),
            ) {
                val units = size.width / previewWidth
                scale(units, pivot = Offset.Zero) {
                    when (mode) {
                        DisplayMode.LIGHT -> drawTimelinePreview(light)
                        DisplayMode.DARK -> drawTimelinePreview(dark)
                        DisplayMode.SYSTEM -> {
                            val middle = previewWidth / 2
                            clipRect(right = middle, bottom = previewHeight) { drawTimelinePreview(light) }
                            clipRect(left = middle, right = previewWidth, bottom = previewHeight) {
                                drawTimelinePreview(dark)
                            }
                        }
                    }
                }
            }
        }
        Text(
            label,
            Modifier.fillMaxWidth().clearAndSetSemantics {},
            color = if (selected) colors.ink else colors.muted,
            style = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading),
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            textAlign = TextAlign.Center,
        )
    }
}

/** Mirror the glint on the selection stroke. The three samples always show their own palettes. */
private fun Modifier.mirrorHighlight(mirror: PaperMirror?, shape: Shape): Modifier {
    if (mirror == null) return this
    return clip(shape).drawWithCache {
        val outline = shape.createOutline(size, layoutDirection, this)
        // The clip leaves the inner half of the stroke, exactly the 2 dp selection border.
        val stroke = Stroke(width = 4.dp.toPx())
        val shine = Color.White.copy(alpha = .9f)
        val stops = listOf(shine.copy(alpha = 0f), shine, shine.copy(alpha = 0f))
        onDrawWithContent {
            drawContent()
            val x = size.width * (.30f + .9f * mirror.amount.value)
            val width = size.width * .20f
            val tint = Brush.horizontalGradient(stops, x - width, x + width)
            fun DrawScope.half() = clipRect(left = center.x) {
                drawOutline(outline, tint, style = stroke)
            }
            half()
            scale(-1f, 1f) { half() }
        }
    }
}

// Coordinates are in the 68 × 44 design space, scaled together on narrow screens.
private fun DrawScope.drawTimelinePreview(colors: TacitPalette) {
    drawRect(colors.paper, size = Size(previewWidth, previewHeight))
    drawPreviewBar(colors.ink, x = 7f, y = 6f, width = 19f, height = 3f)
    drawPreviewBar(colors.muted, x = 7f, y = 12f, width = 46f, height = 1.5f)
    drawCircle(colors.accent, radius = 1.25f, center = Offset(8.5f, 20f), style = Stroke(.9f))
    drawPreviewBar(colors.muted, x = 13f, y = 19.25f, width = 14f, height = 1.5f)
    drawPreviewBar(colors.readingBody, x = 7f, y = 24f, width = 54f, height = 2f)
    drawCircle(colors.accent, radius = 1.5f, center = Offset(8.5f, 32f))
    drawPreviewBar(colors.muted, x = 13f, y = 31.25f, width = 19f, height = 1.5f)
    drawPreviewBar(colors.readingBody, x = 7f, y = 36f, width = 41f, height = 2f)
}

private fun DrawScope.drawPreviewBar(color: Color, x: Float, y: Float, width: Float, height: Float) =
    drawRoundRect(color, topLeft = Offset(x, y), size = Size(width, height), cornerRadius = CornerRadius(height / 2))
