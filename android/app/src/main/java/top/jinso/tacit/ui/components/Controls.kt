package top.jinso.tacit.ui.components

import top.jinso.tacit.ui.uiStrings
import top.jinso.tacit.R
import androidx.compose.animation.Crossfade
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.dp
import top.jinso.tacit.ui.DelayedAppearance
import top.jinso.tacit.ui.ExpandChevron
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.shape.RoundedCornerShape
import top.jinso.tacit.ui.MobileLayout
import top.jinso.tacit.ui.Motion
import top.jinso.tacit.ui.ReadingText
import top.jinso.tacit.ui.disclosureState
import top.jinso.tacit.ui.tacitColors

/** A label, a card and its explanation form one reading unit. Leave the larger gap between units. */
@Composable
internal fun SettingsSection(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp), content = content)
}

@Composable
internal fun GroupCard(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        color = tacitColors.raised,
        contentColor = tacitColors.ink,
        shape = RoundedCornerShape(MobileLayout.settingsRadius.dp),
    ) { Column(content = content) }
}

@Composable
internal fun GroupDivider(afterIcon: Boolean = false) = HorizontalDivider(
    Modifier.padding(start = GroupTextInset + if (afterIcon) settingsIconWidth + 12.dp else 0.dp, end = GroupTextInset),
    thickness = 0.5.dp, color = tacitColors.line,
)

private val settingsIconWidth = 22.dp

@Composable
internal fun SettingsGlyph(icon: ImageVector) {
    Icon(icon, contentDescription = null, Modifier.size(settingsIconWidth), tint = tacitColors.readingBody)
}

/** A bar under scrolling reading text: 16dp of paper fading in above it instead of a rule. */
internal fun Modifier.paperFadeAbove(paper: Color): Modifier = drawBehind {
    val fade = 16.dp.toPx()
    drawRect(
        Brush.verticalGradient(listOf(paper.copy(alpha = 0f), paper), startY = -fade, endY = 0f),
        topLeft = Offset(0f, -fade), size = Size(size.width, fade),
    )
}.background(paper)

@Composable
internal fun Caption(text: String, modifier: Modifier = Modifier, color: Color = tacitColors.muted) {
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = color)
}

@Composable
internal fun ReadRetryRow(message: String, retry: () -> Unit, modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        Text(message, Modifier.weight(1f), color = tacitColors.attention)
        TextAction(uiStrings().text(R.string.retry), retry, color = tacitColors.accent)
    }
}

@Composable
internal fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, style = MaterialTheme.typography.bodySmall,
        fontWeight = FontWeight.Medium, color = tacitColors.muted)
}

/** 卡片里每一行文字离卡片边的距离。卡片外的组标题和组下说明也缩进这么多，和行文字对齐（Mac 设置同样）。 */
internal val GroupTextInset = 18.dp

/** 卡片上方的组标题。上面多留 8dp，和上一组的卡片说明拉开，读起来不会接成一段。 */
@Composable
internal fun GroupLabel(text: String, modifier: Modifier = Modifier) =
    SectionLabel(text, modifier.padding(start = GroupTextInset, end = GroupTextInset, top = 8.dp))

/** 卡片外的一句说明（组下说明、连接状态），和卡片里的行文字对齐。 */
@Composable
internal fun GroupNote(text: String, modifier: Modifier = Modifier, color: Color = tacitColors.muted) =
    SettingHint(text, modifier.padding(horizontal = GroupTextInset), color)

@Composable
internal fun SettingHint(text: String, modifier: Modifier = Modifier, color: Color = tacitColors.muted) =
    ReadingText(text, modifier, color, style = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading))

@Composable
internal fun SettingsEmpty(icon: ImageVector, title: String, detail: String? = null) {
    Column(Modifier.fillMaxWidth().padding(horizontal = GroupTextInset, vertical = 64.dp),
        horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(icon, contentDescription = null, Modifier.size(40.dp), tint = tacitColors.muted)
        Text(title, Modifier.padding(top = 16.dp), style = MaterialTheme.typography.bodyLarge,
            color = tacitColors.ink, textAlign = TextAlign.Center)
        if (detail != null) Text(detail, Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall,
            color = tacitColors.muted, textAlign = TextAlign.Center)
    }
}

@Composable
internal fun SettingsRow(
    title: String,
    status: String? = null,
    problem: Boolean = false,
    icon: ImageVector? = null,
    value: String? = null,
    onClick: (() -> Unit)? = null,
    expanded: Boolean? = null,
    itemCount: Int = 1,
    checked: Boolean? = null,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val secondary = if (problem) tacitColors.attention else tacitColors.muted
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp)
            .then(when {
                onClick == null -> Modifier
                checked != null -> Modifier.toggleable(checked, role = Role.Switch) { onClick() }
                else -> Modifier.clickable(role = Role.Button, onClick = onClick)
            })
            .then(if (expanded != null) Modifier.disclosureState(expanded) else Modifier)
            .padding(horizontal = GroupTextInset, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) SettingsGlyph(icon) else leading?.invoke()
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            // Keep the full model, device or status visible. Wrap the value below the title if it cannot fit beside it.
            if (value == null) Text(title, style = MaterialTheme.typography.bodyLarge)
            else FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                itemVerticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.padding(end = 12.dp), style = MaterialTheme.typography.bodyLarge)
                Text(value, style = MaterialTheme.typography.bodyMedium.copy(fontSize = 15.sp), color = secondary)
            }
            status?.let {
                SettingHint(it, Modifier.padding(top = 2.dp), color = secondary)
            }
        }
        if (trailing != null) trailing()
        else if (onClick != null) {
            if (expanded != null) ExpandChevron(expanded, tacitColors.muted, count = itemCount)
            else Icon(PhIcons.Next, null, Modifier.size(16.dp), tint = tacitColors.faint)
        }
    }
}

@Composable
internal fun NoticeRow(text: String, onClick: () -> Unit) {
    Surface(color = tacitColors.fill, shape = MaterialTheme.shapes.medium, onClick = onClick) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(PhIcons.Problem, null, Modifier.size(16.dp), tint = tacitColors.attention)
            Text(text, Modifier.weight(1f), color = tacitColors.ink)
            Icon(PhIcons.Next, null, Modifier.size(16.dp), tint = tacitColors.muted)
        }
    }
}

internal enum class Mark { OK, PROBLEM, UNKNOWN }

@Composable
internal fun StatusMark(mark: Mark) {
    val check = Modifier.size(18.dp).confirmationSettle(mark == Mark.OK)
    when (mark) {
        Mark.OK -> Icon(PhIcons.Check, null, check, tint = tacitColors.accent)
        Mark.PROBLEM -> Icon(PhIcons.Problem, null, Modifier.size(18.dp), tint = tacitColors.attention)
        Mark.UNKNOWN -> {
            val color = tacitColors.faint
            Canvas(Modifier.size(18.dp)) {
                drawCircle(color, radius = 7.dp.toPx(), style = Stroke(
                    width = 1.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx())),
                ))
            }
        }
    }
}

@Composable
internal fun PrimaryButton(label: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    Button(
        onClick = onClick, modifier = modifier, enabled = enabled, shape = MaterialTheme.shapes.small,
        colors = ButtonDefaults.buttonColors(containerColor = tacitColors.accent, contentColor = tacitColors.onAccent),
    ) { Text(label, textAlign = TextAlign.Center) }
}

@Composable
internal fun TonalButton(
    label: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true,
) {
    Surface(
        onClick = onClick, modifier = modifier.semantics { role = Role.Button }, enabled = enabled,
        shape = MaterialTheme.shapes.small, color = tacitColors.fill,
        contentColor = if (enabled) tacitColors.ink else tacitColors.muted.copy(alpha = .6f),
    ) {
        Box(
            Modifier.heightIn(min = 36.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(label, style = MaterialTheme.typography.labelLarge)
        }
    }
}

@Composable
internal fun TextAction(
    label: String,
    onClick: () -> Unit,
    enabled: Boolean = true,
    color: Color = tacitColors.muted,
    icon: ImageVector? = null,
    weight: FontWeight = FontWeight.Medium,
) {
    TextButton(onClick, enabled = enabled, shape = MaterialTheme.shapes.small,
        colors = ButtonDefaults.textButtonColors(contentColor = color)) {
        if (icon != null) {
            Icon(icon, null, Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
        }
        Text(label, fontWeight = weight, textAlign = TextAlign.Center)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PageBar(title: String, onBack: () -> Unit, close: Boolean = false, actions: @Composable RowScope.() -> Unit = {}) {
    val strings = uiStrings()
    TopAppBar(
        // Material animates the container on its own clock. Keep the bar on the same
        // paper as the page so a theme change never leaves a strip of the old color.
        modifier = Modifier.background(tacitColors.paper),
        expandedHeight = MobileLayout.control.dp,
        title = {
            Crossfade(title, animationSpec = Motion.quick(), label = "page-title") {
                Text(it, style = MaterialTheme.typography.titleLarge, fontSize = MobileLayout.headingSize.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
            }
        },
        navigationIcon = {
            IconButton(onClick = onBack) {
                Icon(if (close) PhIcons.Close else PhIcons.Previous, if (close) strings.text(R.string.close) else strings.text(R.string.back), Modifier.size(21.dp))
            }
        },
        actions = actions,
        colors = TopAppBarDefaults.topAppBarColors(
            containerColor = Color.Transparent, scrolledContainerColor = Color.Transparent,
        ),
    )
}

@Composable
internal fun PrivacyLock() {
    val strings = uiStrings()
    Icon(PhIcons.Lock, strings.text(R.string.private_record), Modifier.size(16.dp), tint = tacitColors.muted)
}

/** Thin accent progress line; the Material default is a heavy ink bar on this palette. */
@Composable
internal fun ProgressLine(modifier: Modifier = Modifier, delayed: Boolean = true) {
    // Startup has already waited under the system splash. Other short reads stay quiet.
    val line: @Composable () -> Unit = {
        LinearProgressIndicator(Modifier.fillMaxWidth(), color = tacitColors.accent, trackColor = tacitColors.fill)
    }
    if (delayed) DelayedAppearance(modifier.fillMaxWidth(), line)
    else Box(modifier.fillMaxWidth()) { line() }
}

/**
 * A floating menu: raised paper, the floating radius and a hairline edge. In dark mode a shadow barely shows
 * against the page, so without the line the menu would melt into what is under it.
 */
@Composable
internal fun TacitMenu(
    expanded: Boolean, onDismissRequest: () -> Unit, modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) = DropdownMenu(
    expanded, onDismissRequest, modifier, shape = MaterialTheme.shapes.large, containerColor = tacitColors.raised,
    border = androidx.compose.foundation.BorderStroke(1.dp, tacitColors.line), content = content,
)
