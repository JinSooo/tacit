package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

/** Keep the consequences and actions in one scroll viewport, including in landscape and at large text sizes. */
@Composable
internal fun TacitDialog(
    onDismissRequest: () -> Unit,
    title: @Composable () -> Unit,
    confirmButton: @Composable () -> Unit,
    text: (@Composable () -> Unit)? = null,
    dismissButton: (@Composable () -> Unit)? = null,
) {
    TacitDialogSurface(onDismissRequest) { inset ->
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = inset, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(Modifier.semantics { heading() }) {
                ProvideTextStyle(MaterialTheme.typography.titleLarge, title)
            }
            if (text != null) ProvideTextStyle(MaterialTheme.typography.bodyLarge.copy(color = tacitColors.readingBody), text)
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
                dismissButton?.invoke()
                confirmButton()
            }
        }
    }
}

@Composable
internal fun TacitDialogSurface(onDismissRequest: () -> Unit, content: @Composable (Dp) -> Unit) {
    Dialog(onDismissRequest, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        val inset = if (uiFormat().screenWidthDp < 360) 16.dp else 24.dp
        Surface(
            Modifier.padding(horizontal = 16.dp, vertical = 12.dp).widthIn(max = 520.dp).fillMaxWidth(),
            shape = MaterialTheme.shapes.large, color = tacitColors.raised, contentColor = tacitColors.ink,
        ) { content(inset) }
    }
}
