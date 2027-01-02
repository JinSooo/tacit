package top.jinso.tacit.ui

import androidx.compose.ui.platform.LocalHapticFeedback

import androidx.compose.ui.hapticfeedback.HapticFeedbackType

import top.jinso.tacit.ui.components.TacitMenu

import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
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
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp
import top.jinso.tacit.R
import top.jinso.tacit.core.TranscriptLineCorrection
import top.jinso.tacit.core.TranscriptLineConflict
import top.jinso.tacit.core.EditableTranscriptLine
import top.jinso.tacit.core.localizeTranscriptLines
import top.jinso.tacit.core.SpeakerChoice
import top.jinso.tacit.core.speakerChoiceTitles
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.TextAction

internal data class ConversationLineDraft(
    val root: String, val version: TranscriptLineCorrection, val input: String, val conflict: Boolean = false,
    val awaiting: TranscriptLineConflict? = null,
)

@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
internal fun ConversationOriginalLine(
    text: AnnotatedString,
    modifier: Modifier = Modifier,
    matches: List<IntRange> = emptyList(),
    private: Boolean = false,
    before: String? = null,
    speakerBefore: String? = null,
    rejected: Boolean = false,
    canCopy: () -> Boolean = { true },
    onEdit: (() -> Unit)? = null,
    onName: (() -> Unit)? = null,
    onSpeaker: (() -> Unit)? = null,
    onCutStart: (() -> Unit)? = null,
    onCutEnd: (() -> Unit)? = null,
    findSelected: Boolean? = null,
) {
    val strings = uiStrings()
    val context = LocalContext.current
    val active = LocalContentActive.current
    var menu by remember { mutableStateOf(false) }
    var original by remember(before, speakerBefore) { mutableStateOf(false) }
    val menuLabel = strings.text(R.string.conversation_line_actions)
    val haptic = LocalHapticFeedback.current
    DisableSelection {
        Box(modifier.fillMaxWidth()) {
            val openMenu = { haptic.performHapticFeedback(HapticFeedbackType.LongPress); menu = true }
            val hold = if (!active) Modifier
            else if (onCutEnd != null) Modifier.combinedClickable(
                onLongClickLabel = menuLabel, onLongClick = openMenu, onClick = onCutEnd,
            ) else Modifier
                .pointerInput(Unit) { detectTapGestures(onLongPress = { openMenu() }) }
                .semantics { onLongClick(menuLabel) { menu = true; true } }
            Row(hold.fillMaxWidth(), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (findSelected != null) FindSentence(text, Modifier.weight(1f), matches, findSelected)
                else TranscriptWords(transcriptWithClocks(text), Modifier.weight(1f), matches)
                if (rejected && onEdit != null) {
                    Caption(strings.text(R.string.conversation_line_conflict_action), Modifier.clickable(enabled = active, onClick = onEdit))
                } else if (before != null || speakerBefore != null) {
                    Caption(strings.text(R.string.conversation_line_corrected), Modifier.clickable(enabled = active) { original = true })
                }
            }
            TacitMenu(menu && active, onDismissRequest = { menu = false }) {
                if (onEdit != null) {
                    DropdownMenuItem(text = { Text(strings.text(R.string.conversation_edit_line)) }, onClick = {
                        menu = false
                        onEdit()
                    })
                }
                if (onSpeaker != null) {
                    DropdownMenuItem(text = { Text(strings.text(R.string.conversation_change_speaker)) }, onClick = {
                        menu = false
                        onSpeaker()
                    })
                }
                if (onName != null) {
                    DropdownMenuItem(text = { Text(strings.text(R.string.conversation_name_participant)) }, onClick = {
                        menu = false
                        onName()
                    })
                }
                DropdownMenuItem(text = { Text(strings.text(R.string.conversation_copy_line)) }, onClick = {
                    menu = false
                    if (canCopy()) copyRecordText(context, text.text, private)
                })
                if (onCutStart != null) {
                    DropdownMenuItem(text = { Text(strings.text(R.string.conversation_delete_part), color = tacitColors.attention) },
                        onClick = {
                            menu = false
                            onCutStart()
                        })
                }
            }
        }
    }
    // The dialog sits in its own window but inherits the transcript's text selection; a long press on its text would crash.
    if (active && original && (before != null || speakerBefore != null)) DisableSelection {
        TacitDialog(onDismissRequest = { original = false },
            title = { Text(strings.text(if (before != null) R.string.conversation_line_before else R.string.conversation_speaker_before)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (before != null && speakerBefore != null) {
                        Caption(strings.text(R.string.conversation_speaker_before))
                        Text(speakerBefore)
                        Caption(strings.text(R.string.conversation_line_before))
                    } else if (speakerBefore != null) Text(speakerBefore)
                    if (before != null) Text(before)
                }
            },
            confirmButton = { TextAction(strings.text(R.string.close), { original = false }) })
    }
}

internal fun ConversationLineDraft.canSave(line: EditableTranscriptLine) =
    awaiting == null && line.copy(text = version.originalText).replacingText(input) != null

/** Keep the field above the action bar when a line wraps or the keyboard changes height.
 * Request focus only on entry, never on each edit or when dismissing the keyboard. */
@Composable
internal fun Modifier.transcriptEditor(): Modifier {
    val focus = remember { FocusRequester() }
    val reveal = remember { BringIntoViewRequester() }
    var height by remember { mutableIntStateOf(0) }
    val keyboard = WindowInsets.ime.getBottom(LocalDensity.current)
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(height, keyboard) {
        if (height > 0) {
            withFrameNanos { }
            reveal.bringIntoView()
        }
    }
    return this.focusRequester(focus).bringIntoViewRequester(reveal).onSizeChanged { height = it.height }
}

@Composable
internal fun ConversationInlineEditor(
    draft: ConversationLineDraft, line: EditableTranscriptLine, busy: Boolean, error: Boolean,
    viewportHeight: Dp,
    onChange: (String) -> Unit, onSave: () -> Unit,
) {
    val strings = uiStrings()
    val format = uiFormat()
    val valid = draft.canSave(line)
    DisableSelection {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (line.prefix.isNotBlank()) Caption(format.transcriptTimes(localizeTranscriptLines(line.prefix, format.lang, strings)))
            if (draft.conflict) {
                Caption(strings.text(R.string.conversation_line_current))
                TranscriptWords(when {
                    draft.awaiting == null -> draft.version.originalText
                    draft.awaiting.currentText != null -> draft.awaiting.currentText
                    draft.awaiting.revisionId != null -> strings.text(R.string.conversation_line_syncing)
                    else -> strings.text(R.string.conversation_removed)
                })
            }
            OutlinedTextField(draft.input, onChange, Modifier.fillMaxWidth().heightIn(max = viewportHeight).transcriptEditor(),
                label = { Text(strings.text(R.string.conversation_edit_line)) },
                minLines = 1, maxLines = 5, enabled = !busy,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { if (valid && !busy) onSave() }))
            if (error) Caption(strings.text(R.string.operation_failed), color = tacitColors.attention)
        }
    }
}

/** A line whose speaker is being chosen. The edit carries the version and line it was read from. */
internal data class SpeakerPick(
    val root: String, val edit: TranscriptLineCorrection, val choices: List<SpeakerChoice>, val restore: SpeakerChoice?,
)

@Composable
internal fun SpeakerPicker(pick: SpeakerPick, busy: Boolean, display: (String) -> String,
                           onPick: (String) -> Unit, onDismiss: () -> Unit) {
    val strings = uiStrings()
    val titles = speakerChoiceTitles(pick.choices + listOfNotNull(pick.restore), display)
    DisableSelection {
        TacitDialog(onDismissRequest = { if (!busy) onDismiss() },
            title = { Text(strings.text(R.string.conversation_change_speaker)) },
            text = {
                Column {
                    for ((index, choice) in pick.choices.withIndex()) SpeakerPickerRow(titles[index], busy) { onPick(choice.speaker) }
                    pick.restore?.let { restore ->
                        SpeakerPickerRow(strings.text(R.string.conversation_restore_speaker, titles.last()), busy) {
                            onPick(restore.speaker)
                        }
                    }
                }
            },
            confirmButton = { TextAction(strings.text(R.string.cancel), onDismiss, enabled = !busy) })
    }
}

@Composable
private fun SpeakerPickerRow(text: String, busy: Boolean, onClick: () -> Unit) {
    Text(text, Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = !busy, onClick = onClick)
        .wrapContentHeight(Alignment.CenterVertically), color = tacitColors.readingBody)
}
