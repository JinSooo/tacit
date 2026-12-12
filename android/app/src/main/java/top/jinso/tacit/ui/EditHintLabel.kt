package top.jinso.tacit.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import top.jinso.tacit.R
import top.jinso.tacit.data.EditHints
import top.jinso.tacit.ui.components.Caption

@Composable
internal fun EditHintLabel(hints: EditHints, kind: EditHints.Kind, pageVisible: Boolean, modifier: Modifier = Modifier, message: Int? = null) {
    var inViewport by remember { mutableStateOf(false) }
    val visible = pageVisible && inViewport
    LaunchedEffect(hints, kind, visible) { hints.recordAppearance(kind, visible) }
    val text = message ?: when (kind) {
        EditHints.Kind.TIMELINE -> R.string.timeline_edit_hint
        EditHints.Kind.CONVERSATION -> R.string.conversation_edit_hint
    }
    Caption(uiStrings().text(text), modifier.onGloballyPositioned { inViewport = !it.boundsInWindow().isEmpty })
}
