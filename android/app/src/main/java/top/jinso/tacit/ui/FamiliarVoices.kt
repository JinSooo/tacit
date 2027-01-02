package top.jinso.tacit.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.FamiliarVoice
import top.jinso.tacit.audio.VoiceReview
import top.jinso.tacit.audio.VoiceRow
import top.jinso.tacit.audio.VoiceSource
import top.jinso.tacit.core.normalizeParticipantName
import top.jinso.tacit.ui.components.*

@Composable
private fun ListenToVoice(audio: AudioController, source: VoiceSource, id: String?, notify: (String) -> Unit,
                          directory: Boolean = false) {
    val strings = uiStrings()
    val owner = remember(source, id) { Any() }
    val lifecycle = (LocalActivity.current as? LifecycleOwner)?.lifecycle
    val current by audio.playingSpeaker.collectAsState()
    val playing = current == source.key
    val scope = rememberCoroutineScope()
    DisposableEffect(audio, owner, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) audio.stopTranscriptPlayback(owner)
        }
        lifecycle?.addObserver(observer)
        onDispose {
            lifecycle?.removeObserver(observer)
            audio.stopTranscriptPlayback(owner)
        }
    }
    val label = when {
        playing -> strings.text(R.string.preview_stop)
        directory -> strings.text(R.string.voice_preview_length, source.seconds)
        id != null -> strings.text(R.string.voice_listen_sample)
        else -> strings.text(R.string.voice_listen_now, source.seconds)
    }
    TextAction(label, {
        if (lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == true) {
            val loading = audio.familiarVoices.play(source, id, owner)
            scope.launch {
                try { withContext(Dispatchers.IO) { loading.get() } }
                catch (e: CancellationException) { throw e }
                catch (_: Exception) { notify(strings.text(R.string.preview_unavailable)) }
            }
        }
    }, icon = if (playing) PhIcons.Pause else PhIcons.Play)
}

@Composable
private fun ReferenceRow(item: VoiceRow, listen: @Composable (VoiceSource, String?) -> Unit) {
    val format = uiFormat()
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.weight(1f)) {
            Text(item.name, style = MaterialTheme.typography.bodyLarge, color = tacitColors.ink)
            Caption(format.dateAndClock(item.start, year = format.inAnotherYear(item.start)))
        }
        if (item.source == null) Caption(uiStrings().text(R.string.voice_source_expired))
        else listen(item.source, item.id)
    }
}

@Composable
internal fun VoiceEditorOptions(
    audio: AudioController, draft: ConversationAliasDraft, busy: Boolean, notify: (String) -> Unit,
    update: (ConversationAliasDraft) -> Unit,
) {
    val strings = uiStrings()
    val line = draft.source
    if (line.recordId != line.revisionId) return
    var review by remember(line) { mutableStateOf<VoiceReview?>(null) }
    var failed by remember(line) { mutableStateOf(false) }
    var loaded by remember(line) { mutableStateOf(false) }
    val latest by rememberUpdatedState(draft)
    LaunchedEffect(line) {
        try {
            review = withContext(Dispatchers.IO) {
                audio.familiarVoices.review(line, compare = draft.original.isEmpty()).get()
            }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed = true }
        loaded = true
        if (latest.teaching != null && (review?.source != latest.teaching || review?.saved == true)) {
            update(latest.copy(teaching = null))
        }
    }
    val result = review
    if (result == null) {
        if (loaded) Caption(strings.text(if (failed) R.string.voice_compare_failed else R.string.voice_save_short))
        return
    }
    var picking by remember(line) { mutableStateOf(false) }
    VoiceReviewContent(result, draft, busy, update, browse = {
        audio.stopPlayback()
        picking = true
    }) { source, id -> ListenToVoice(audio, source, id, notify) }
    if (picking) {
        TacitDialogSurface(onDismissRequest = { picking = false }) { inset ->
            Column(Modifier.padding(horizontal = inset, vertical = 12.dp)) {
                PageBar(strings.text(R.string.saved_voices), onBack = { picking = false }, close = true)
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SavedVoicesPage(audio, 0, notify) { name ->
                        picking = false
                        update(latest.copy(input = name, teaching = null))
                    }
                }
            }
        }
    }
}

@Composable
internal fun VoiceReviewContent(
    result: VoiceReview, draft: ConversationAliasDraft, busy: Boolean, update: (ConversationAliasDraft) -> Unit,
    browse: (() -> Unit)? = null,
    listen: @Composable (VoiceSource, String?) -> Unit,
) {
    val strings = uiStrings()
    val name = normalizeParticipantName(draft.input)
    val selected = draft.teaching == result.source
    val enabled = !busy && !name.isNullOrEmpty()
    DisableSelection {
        Column(Modifier.fillMaxWidth().padding(top = 8.dp)) {
            result.match?.let { reference ->
                Caption(strings.text(R.string.voice_compare_similar))
                ReferenceRow(reference, listen)
                TextAction(strings.text(R.string.voice_compare_use), { update(draft.withName(reference.name)) },
                    enabled = !busy && name != reference.name, color = tacitColors.accent)
            }
            if (result.canBrowse && browse != null) {
                TextAction(strings.text(R.string.voice_choose), browse, enabled = !busy, color = tacitColors.accent)
            }
            listen(result.source, null)
            if (result.saved) Caption(strings.text(R.string.voice_saved_here))
            else {
                Row(Modifier.fillMaxWidth().toggleable(selected, enabled, Role.Switch) { on ->
                    update(draft.copy(teaching = result.source.takeIf { on }))
                }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(strings.text(R.string.voice_save_local), Modifier.weight(1f),
                        style = MaterialTheme.typography.bodyMedium, color = tacitColors.ink)
                    Switch(selected, null, enabled = enabled,
                        colors = SwitchDefaults.colors(checkedTrackColor = tacitColors.accent))
                }
                if (selected) Caption(strings.text(R.string.voice_save_consent))
            }
        }
    }
}

@Composable
internal fun SavedVoicesPage(
    audio: AudioController, resumed: Int, notify: (String) -> Unit, choose: ((String) -> Unit)? = null,
) {
    val strings = uiStrings()
    val voices = audio.familiarVoices
    val version by voices.changes.collectAsState()
    var retry by remember { mutableIntStateOf(0) }
    var rows by remember { mutableStateOf<List<VoiceRow>?>(null) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(resumed, version, retry) {
        failed = false
        try { rows = withContext(Dispatchers.IO) { voices.list(picking = choose != null).get() } }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { rows = null; failed = true }
    }
    val loaded = rows
    when {
        failed -> ReadRetryRow(strings.text(R.string.voices_unavailable), { retry++ })
        loaded == null -> ProgressLine()
        loaded.isEmpty() -> GroupNote(strings.text(R.string.voice_save_empty))
        else -> VoiceDirectory(loaded, choose, stop = audio::stopPlayback, edit = { row, replacement ->
            withContext(Dispatchers.IO) { voices.edit(row, replacement).get() }
        }) { row -> row.source?.let { ListenToVoice(audio, it, row.id, notify, directory = true) } }
    }
}

private data class VoiceEdit(val row: VoiceRow, val rename: Boolean)

@Composable
internal fun VoiceDirectory(
    rows: List<VoiceRow>, choose: ((String) -> Unit)?, stop: () -> Unit,
    edit: suspend (VoiceRow, String?) -> Unit, listen: @Composable (VoiceRow) -> Unit,
) {
    val strings = uiStrings()
    val focus = LocalFocusManager.current
    val format = uiFormat()
    var query by remember { mutableStateOf("") }
    var opened by remember { mutableStateOf<String?>(null) }
    var pending by remember { mutableStateOf<VoiceEdit?>(null) }
    val all = remember(rows) { FamiliarVoice.directory(rows, "") }
    val groups = remember(all, query) { if (query.isEmpty()) all else FamiliarVoice.directory(rows, query) }
    if (all.size >= FamiliarVoice.searchStartsAt || query.isNotEmpty()) {
        SearchField(query, { query = it; opened = null }, strings.text(R.string.voice_find),
            { focus.clearFocus() }, Modifier.fillMaxWidth(), autoCorrect = false)
    }
    if (groups.isEmpty()) {
        GroupNote(strings.text(R.string.voice_no_match))
    } else {
        SettingsSection {
            GroupCard {
                groups.entries.forEachIndexed { index, (name, samples) ->
                    key(name) {
                        if (index > 0) GroupDivider()
                        val expanded = opened == name
                        val count = strings.quantity(R.plurals.voice_sample_count, samples.size, samples.size)
                        val latest = samples.first().start
                        val date = format.calendarDate(latest, format.inAnotherYear(latest))
                        SettingsRow(name, status = if (expanded) count else "$count · $date", expanded = expanded,
                            itemCount = samples.size, onClick = {
                                focus.clearFocus()
                                opened = if (expanded) null else name
                            })
                        if (expanded) {
                            if (choose != null) {
                                Box(Modifier.padding(horizontal = 8.dp)) {
                                    TextAction(strings.text(R.string.voice_compare_use), { choose(name) }, color = tacitColors.accent)
                                }
                            }
                            for (row in samples) key(row.id) {
                                GroupDivider()
                                VoiceSampleRow(row, choose == null, listen) {
                                    stop()
                                    pending = VoiceEdit(row, rename = it)
                                }
                            }
                        }
                    }
                }
            }
            GroupNote(strings.text(R.string.voice_save_hint))
        }
    }
    pending?.let { operation ->
        VoiceEditDialog(operation, { pending = null }) { replacement ->
            edit(operation.row, replacement)
            if (replacement != null) {
                query = ""
                opened = replacement
            }
            pending = null
        }
    }
}

private fun UiFormat.voiceTime(row: VoiceRow): String =
    calendarDate(row.start, inAnotherYear(row.start)) + " " + clock(row.start, seconds = true)

@Composable
private fun VoiceSampleRow(
    row: VoiceRow, manage: Boolean, listen: @Composable (VoiceRow) -> Unit, action: (Boolean) -> Unit,
) {
    val strings = uiStrings()
    val at = uiFormat().voiceTime(row)
    Row(Modifier.fillMaxWidth().padding(start = GroupTextInset, end = if (manage) 4.dp else GroupTextInset)
        .heightIn(min = 52.dp).padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.SpaceBetween,
            itemVerticalAlignment = Alignment.CenterVertically) {
            Caption(at, Modifier.padding(end = 8.dp))
            if (row.source == null) Caption(strings.text(R.string.voice_source_expired))
            else listen(row)
        }
        if (manage) {
            var menu by remember { mutableStateOf(false) }
            Box {
                IconButton(onClick = { menu = true }) {
                    Icon(PhIcons.More, strings.text(R.string.voice_manage, row.name, at), tint = tacitColors.ink)
                }
                TacitMenu(menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text(strings.text(R.string.voice_rename)) },
                        onClick = { menu = false; action(true) })
                    DropdownMenuItem(text = { Text(strings.text(R.string.voice_forget_action), color = tacitColors.attention) },
                        onClick = { menu = false; action(false) })
                }
            }
        }
    }
}

@Composable
private fun VoiceEditDialog(operation: VoiceEdit, dismiss: () -> Unit, submit: suspend (String?) -> Unit) {
    val (row, rename) = operation
    val scope = rememberCoroutineScope()
    val strings = uiStrings()
    val at = uiFormat().voiceTime(row)
    var draft by remember(operation) { mutableStateOf(row.name) }
    var failed by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    val name = normalizeParticipantName(draft)
    val enabled = !saving && (!rename || (!name.isNullOrEmpty() && name != row.name))
    TacitDialog(
        onDismissRequest = { if (!saving) dismiss() },
        title = { Text(strings.text(if (rename) R.string.voice_rename_title else R.string.voice_forget_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (rename) {
                    Caption(at)
                    OutlinedTextField(draft, { draft = it; failed = false }, Modifier.fillMaxWidth(),
                        singleLine = true, enabled = !saving, isError = name == null,
                        label = { Text(strings.text(R.string.voice_name_label)) })
                    if (name == null) Caption(strings.text(R.string.voice_name_invalid), color = tacitColors.attention)
                    Caption(strings.text(R.string.voice_rename_body))
                } else Text(strings.text(R.string.voice_forget_body, row.name, at))
                if (failed) Caption(strings.text(R.string.operation_failed), color = tacitColors.attention)
            }
        },
        confirmButton = {
            TextAction(strings.text(if (rename) R.string.save else R.string.voice_forget_confirm), {
                if (enabled) {
                    val replacement = if (rename) requireNotNull(name) else null
                    saving = true
                    scope.launch {
                        try { submit(replacement) }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { failed = true; saving = false }
                    }
                }
            }, enabled = enabled, color = if (rename) tacitColors.accent else tacitColors.attention)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), dismiss, enabled = !saving) },
    )
}
