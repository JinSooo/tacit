package top.jinso.tacit.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.ui.components.GroupCard
import top.jinso.tacit.ui.components.GroupDivider
import top.jinso.tacit.ui.components.GroupTextInset
import top.jinso.tacit.ui.components.SettingsRow

private val ringInset = 4.dp
private const val previewWidth = 68f
private const val previewHeight = 44f

private fun DisplayMode.title(): Int = when (this) {
    DisplayMode.SYSTEM -> R.string.appearance_system
    DisplayMode.LIGHT -> R.string.appearance_light
    DisplayMode.DARK -> R.string.appearance_dark
}

private fun ThemeAccent.title(): Int = when (this) {
    ThemeAccent.JADE -> R.string.accent_jade
    ThemeAccent.BLUE -> R.string.accent_blue
    ThemeAccent.PLUM -> R.string.accent_plum
}

@Composable
internal fun AppearanceSettings(prefs: Preferences) {
    val appearance by prefs.appearance.collectAsState()
    val strings = uiStrings()
    val dark = appearance.mode.dark ?: isSystemInDarkTheme()
    val lightPreview = paletteFor(appearance.accent, isDark = false)
    val darkPreview = paletteFor(appearance.accent, isDark = true)
    GroupCard {
        Column(Modifier.padding(vertical = 12.dp)) {
            Text(
                strings.text(R.string.appearance),
                Modifier.padding(horizontal = GroupTextInset),
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.Medium,
            )
            // Align the thumbnail itself with the title and leave room for its selection ring.
            BoxWithConstraints(Modifier.padding(horizontal = GroupTextInset - ringInset, vertical = 4.dp)) {
                val gap = 16.dp - ringInset * 2
                val modes = DisplayMode.entries
                val choiceWidth = with(LocalDensity.current) {
                    val available = constraints.maxWidth - gap.roundToPx() * (modes.size - 1)
                    minOf(previewWidth.dp + ringInset * 2, (available / modes.size).coerceAtLeast(0).toDp())
                }
                Row(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(gap)) {
                    modes.forEach { mode ->
                        DisplayModeChoice(
                            label = strings.text(mode.title()),
                            mode = mode,
                            selected = appearance.mode == mode,
                            width = choiceWidth,
                            light = lightPreview,
                            dark = darkPreview,
                            choose = { prefs.setDisplayMode(mode) },
                        )
                    }
                }
            }
        }
        GroupDivider()
        SettingsRow(strings.text(R.string.theme_accent), trailing = {
            ThemeColorChoices(appearance.accent, dark, prefs::setThemeAccent)
        })
    }
}

@Composable
private fun DisplayModeChoice(
    label: String,
    mode: DisplayMode,
    selected: Boolean,
    width: Dp,
    light: TacitPalette,
    dark: TacitPalette,
    choose: () -> Unit,
) {
    val colors = tacitColors
    val ringShape = MaterialTheme.shapes.medium
    Column(
        Modifier.width(width).heightIn(min = 48.dp).clip(ringShape)
            .selectable(selected, role = Role.RadioButton, onClick = choose)
            .semantics { contentDescription = label },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            Modifier.fillMaxWidth()
                .then(if (selected) Modifier.border(2.dp, colors.accent, ringShape) else Modifier)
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
            style = MaterialTheme.typography.bodySmall,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun ThemeColorChoices(selectedAccent: ThemeAccent, dark: Boolean, choose: (ThemeAccent) -> Unit) {
    val strings = uiStrings()
    val targetSize = 48.dp
    val dotSize = 18.dp
    val dotSpacing = 8.dp
    val inwardOffset = targetSize - (dotSize + ringInset * 2 + dotSpacing)
    val accents = ThemeAccent.entries
    Row(Modifier.selectableGroup()) {
        accents.forEachIndexed { index, accent ->
            val label = strings.text(accent.title())
            val selected = accent == selectedAccent
            val color = paletteFor(accent, dark).accent
            Box(
                Modifier.size(targetSize)
                    .selectable(selected, role = Role.RadioButton, onClick = { choose(accent) })
                    .semantics { contentDescription = label },
                contentAlignment = Alignment.Center,
            ) {
                // Bring the dots closer together inside three separate, full-size touch targets.
                val offset = inwardOffset * (accents.lastIndex / 2 - index)
                Box(
                    Modifier.offset(x = offset)
                        .then(if (selected) Modifier.border(2.dp, color, CircleShape) else Modifier)
                        .padding(ringInset),
                ) {
                    Spacer(Modifier.size(dotSize).background(color, CircleShape))
                }
            }
        }
    }
}

// Coordinates are in the 68 × 44 design space, scaled together on narrow screens.
private fun DrawScope.drawTimelinePreview(colors: TacitPalette) {
    drawRect(colors.paper, size = Size(previewWidth, previewHeight))
    drawRect(colors.fill, size = Size(13f, previewHeight))

    drawPreviewBar(colors.ink, x = 20f, y = 7f, width = 20f, height = 3f)
    drawPreviewBar(colors.accent, x = 20f, y = 15f, width = 9f, height = 2f)
    drawPreviewBar(colors.accent, x = 31f, y = 15f, width = 5f, height = 2f)
    drawPreviewBar(colors.accent, x = 38f, y = 15f, width = 13f, height = 2f)

    drawCircle(colors.accent, radius = 1.85f, center = Offset(22.5f, 24.75f), style = Stroke(1.3f))
    drawCircle(colors.faint, radius = 2.5f, center = Offset(22.5f, 35.25f))

    val segmentInk = colors.ink.copy(alpha = 0.7f)
    drawPreviewBar(segmentInk, x = 29f, y = 22f, width = 28f, height = 2f)
    drawPreviewBar(colors.faint, x = 29f, y = 26f, width = 20f, height = 1.5f)
    drawPreviewBar(segmentInk, x = 29f, y = 32.5f, width = 22f, height = 2f)
    drawPreviewBar(colors.faint, x = 29f, y = 36.5f, width = 14f, height = 1.5f)
}

private fun DrawScope.drawPreviewBar(color: Color, x: Float, y: Float, width: Float, height: Float) =
    drawRoundRect(color, topLeft = Offset(x, y), size = Size(width, height), cornerRadius = CornerRadius(height / 2))
