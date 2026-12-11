package top.jinso.tacit.ui

import androidx.compose.ui.platform.LocalHapticFeedback

import androidx.compose.ui.hapticfeedback.HapticFeedbackType

import top.jinso.tacit.ui.components.TacitMenu

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.core.normalizeParticipantName
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.TextAction

internal data class ConversationAliasDraft(val source: ConversationPointSource, val expected: String?, val input: String)

@Composable
internal fun ParticipantNameMenu(onName: (() -> Unit)?, private: Boolean, copyText: () -> String?, content: @Composable () -> Unit) {
    if (onName == null || !LocalContentActive.current) {
        content()
        return
    }
    val strings = uiStrings()
    val context = LocalContext.current
    val label = strings.text(R.string.conversation_name_participant)
    var menu by remember { mutableStateOf(false) }
    // Long press gives the same tick as a long press on a segment, so both read as "a menu is coming".
    val haptic = LocalHapticFeedback.current
    // Long press opens this menu instead of a text selection, like an original line. The menu also lives outside the
    // page's selection: a selectable in a popup crashes the selection manager ("layouts are not part of the same hierarchy").
    DisableSelection {
        Box(Modifier.fillMaxWidth()
            .pointerInput(Unit) { detectTapGestures(onLongPress = { haptic.performHapticFeedback(HapticFeedbackType.LongPress); menu = true }) }
            .semantics { onLongClick(label) { menu = true; true } }) {
            content()
            TacitMenu(menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(text = { Text(label) }, onClick = { menu = false; onName() })
                DropdownMenuItem(text = { Text(strings.text(R.string.copy)) }, onClick = {
                    menu = false
                    copyText()?.let { copyRecordText(context, it, private) }
                })
            }
        }
    }
}

@Composable
internal fun ParticipantNameEditor(input: String, busy: Boolean, error: Boolean,
    change: (String) -> Unit, save: () -> Unit, cancel: () -> Unit) {
    val strings = uiStrings()
    val focus = remember { FocusRequester() }
    val valid = !busy && normalizeParticipantName(input) != null
    DisableSelection {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            OutlinedTextField(input, change, Modifier.fillMaxWidth().focusRequester(focus),
                label = { Text(strings.text(R.string.conversation_name_participant)) },
                singleLine = true, enabled = !busy, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { if (valid) save() }))
            if (error) Caption(strings.text(R.string.operation_failed), color = tacitColors.attention)
            Row(Modifier.align(Alignment.End)) {
                TextAction(strings.text(R.string.cancel), cancel, enabled = !busy)
                TextAction(strings.text(R.string.save), save, enabled = valid, color = tacitColors.accent)
            }
        }
    }
    LaunchedEffect(Unit) { focus.requestFocus() }
}
