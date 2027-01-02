package top.jinso.tacit.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.shape.RoundedCornerShape
import top.jinso.tacit.R
import top.jinso.tacit.ui.MobileLayout
import top.jinso.tacit.ui.tacitColors
import top.jinso.tacit.ui.uiStrings

@Composable
internal fun searchFieldHeight() = with(LocalDensity.current) {
    maxOf(MobileLayout.control.dp, MaterialTheme.typography.bodyLarge.lineHeight.toDp() + 16.dp)
}

@Composable
internal fun SearchField(
    query: String, onChange: (String) -> Unit, placeholder: String, onSearch: () -> Unit,
    modifier: Modifier = Modifier, autoCorrect: Boolean? = null, showLens: Boolean = true,
) {
    val strings = uiStrings()
    val style = MaterialTheme.typography.bodyLarge
    val shape = RoundedCornerShape(MobileLayout.fieldRadius.dp)
    val height = searchFieldHeight()
    var focused by remember { mutableStateOf(false) }
    BasicTextField(
        value = query,
        onValueChange = onChange,
        modifier = modifier.onFocusChanged { focused = it.isFocused }.semantics { contentDescription = placeholder },
        singleLine = true,
        textStyle = style.copy(color = tacitColors.ink),
        cursorBrush = SolidColor(tacitColors.accent),
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = autoCorrect, imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { onSearch() }),
        decorationBox = { field ->
            BoxWithConstraints {
                val hint = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading)
                val measure = rememberTextMeasurer()
                val leading = if (showLens) 28.dp else 0.dp
                val room = with(LocalDensity.current) { (maxWidth - 12.dp - leading - 12.dp).roundToPx().coerceAtLeast(0) }
                val compact = query.isEmpty() && measure.measure(placeholder, style, softWrap = false).size.width > room
                // Keep the caret and back button in place when a large-type hint would make the field taller.
                val below = compact && measure.measure(placeholder, hint, constraints = Constraints(maxWidth = room))
                    .size.height > with(LocalDensity.current) { (height - 8.dp).roundToPx() }
                Column {
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = height)
                            .background(tacitColors.raised, shape)
                            .border(1.dp, if (focused) tacitColors.accent.copy(alpha = .76f) else tacitColors.faint.copy(alpha = .40f), shape)
                            .padding(start = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (showLens) Icon(PhIcons.Search, null, Modifier.size(20.dp), tint = if (focused) tacitColors.accent else tacitColors.muted)
                        Box(Modifier.weight(1f).padding(start = if (showLens) 8.dp else 0.dp, end = if (query.isEmpty()) 12.dp else 0.dp),
                            contentAlignment = Alignment.CenterStart) {
                            if (query.isEmpty() && !below) Text(placeholder, Modifier.clearAndSetSemantics {},
                                color = tacitColors.muted, style = if (compact) hint else style)
                            field()
                        }
                        if (query.isNotEmpty()) IconButton(onClick = { onChange("") }) {
                            Icon(PhIcons.Close, strings.text(R.string.clear_search),
                                Modifier.size(17.dp).background(tacitColors.muted, androidx.compose.foundation.shape.CircleShape)
                                    .padding(2.dp), tint = tacitColors.raised)
                        }
                    }
                    if (below) Text(placeholder, Modifier.padding(top = 8.dp).clearAndSetSemantics {},
                        color = tacitColors.muted, style = hint)
                }
            }
        },
    )
}
