package top.jinso.tacit.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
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
        strings.text(R.string.appearance),
        value = strings.text(appearance.mode.title()),
        onClick = { showing = true },
    )
    if (!showing) return
    ModalBottomSheet(
        onDismissRequest = { showing = false },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp),
        containerColor = tacitColors.paper, contentColor = tacitColors.ink,
        dragHandle = { BottomSheetDefaults.DragHandle(color = tacitColors.faint) },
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
            DisplayModeChoices(appearance, prefs)
        }
    }
}

@Composable
private fun DisplayModeChoices(appearance: Appearance, prefs: Preferences) {
    val strings = uiStrings()
    val lightPreview = paletteFor(appearance.accent, isDark = false)
    val darkPreview = paletteFor(appearance.accent, isDark = true)
    GroupCard {
        Row(
            Modifier.padding(horizontal = GroupTextInset - ringInset, vertical = 16.dp).selectableGroup(),
            horizontalArrangement = Arrangement.spacedBy(16.dp - ringInset * 2),
        ) {
            DisplayMode.entries.forEach { mode ->
                DisplayModeChoice(
                    label = strings.text(mode.title()),
                    mode = mode,
                    selected = appearance.mode == mode,
                    light = lightPreview,
                    dark = darkPreview,
                    choose = { prefs.setDisplayMode(mode) },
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
