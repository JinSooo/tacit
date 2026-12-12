package top.jinso.tacit.ui.components

import top.jinso.tacit.ui.uiStrings
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.ui.uiFormat
import androidx.compose.animation.Crossfade
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.dp
import top.jinso.tacit.ui.DelayedAppearance
import top.jinso.tacit.ui.ExpandChevron
import top.jinso.tacit.ui.Motion
import top.jinso.tacit.ui.tacitColors

@Composable
internal fun GroupCard(content: @Composable ColumnScope.() -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        color = tacitColors.raised,
        contentColor = tacitColors.ink,
        shape = MaterialTheme.shapes.medium,
        border = androidx.compose.foundation.BorderStroke(1.dp, tacitColors.line),
    ) { Column(content = content) }
}

@Composable
internal fun GroupDivider() = HorizontalDivider(color = tacitColors.line)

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
internal val GroupTextInset = 12.dp

/** 卡片上方的组标题。上面多留 8dp，和上一组的卡片说明拉开，读起来不会接成一段。 */
@Composable
internal fun GroupLabel(text: String, modifier: Modifier = Modifier) =
    SectionLabel(text, modifier.padding(start = GroupTextInset, end = GroupTextInset, top = 8.dp))

/** 卡片外的一句说明（组下说明、连接状态），和卡片里的行文字对齐。 */
@Composable
internal fun GroupNote(text: String, modifier: Modifier = Modifier, color: Color = tacitColors.muted) =
    Caption(text, modifier.padding(horizontal = GroupTextInset), color)

@Composable
internal fun SettingsRow(
    title: String,
    status: String? = null,
    problem: Boolean = false,
    icon: ImageVector? = null,
    value: String? = null,
    onClick: (() -> Unit)? = null,
    expanded: Boolean? = null,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val english = uiFormat().lang == AppLang.EN
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .padding(horizontal = GroupTextInset, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) {
            Box(Modifier.size(32.dp).background(tacitColors.fill, RoundedCornerShape(8.dp)), contentAlignment = Alignment.Center) {
                Icon(icon, null, Modifier.size(18.dp), tint = tacitColors.ink)
            }
        } else leading?.invoke()
        // 两行的行（标题加一句说明）上下也留 12dp，和单行的行在 48dp 里居中时一样，不显得顶着边。
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            status?.let {
                Text(it, style = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading),
                    color = if (problem) tacitColors.attention else tacitColors.muted)
            }
        }
        if (value != null) {
            Text(value, Modifier.widthIn(max = 160.dp), style = MaterialTheme.typography.bodySmall,
                color = if (problem) tacitColors.attention else tacitColors.muted,
                maxLines = if (english) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis)
        }
        if (trailing != null) trailing()
        else if (onClick != null) {
            if (expanded != null) ExpandChevron(expanded, tacitColors.muted)
            else Icon(PhIcons.Next, null, Modifier.size(16.dp), tint = tacitColors.muted)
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
internal fun StatusMark(mark: Mark) = Crossfade(mark, animationSpec = Motion.quick(), label = "status-mark") { mark ->
    when (mark) {
        Mark.OK -> Icon(PhIcons.Check, null, Modifier.size(18.dp), tint = tacitColors.accent)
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
internal fun PrimaryButton(label: String, onClick: () -> Unit, enabled: Boolean = true, modifier: Modifier = Modifier) {
    Button(
        onClick = onClick, modifier = modifier, enabled = enabled, shape = MaterialTheme.shapes.small,
        colors = ButtonDefaults.buttonColors(containerColor = tacitColors.accent, contentColor = tacitColors.onAccent),
    ) { Text(label) }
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
        title = {
            Crossfade(title, animationSpec = Motion.quick(), label = "page-title") {
                Text(it, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
            }
        },
        navigationIcon = {
            IconButton(onClick = onBack) {
                Icon(if (close) PhIcons.Close else PhIcons.Back, if (close) strings.text(R.string.close) else strings.text(R.string.back))
            }
        },
        actions = actions,
        colors = TopAppBarDefaults.topAppBarColors(containerColor = tacitColors.paper),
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
