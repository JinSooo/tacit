package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.data.SharedGrant
import top.jinso.tacit.R
import top.jinso.tacit.core.localizeTranscriptLines
import top.jinso.tacit.core.readableTranscript
import top.jinso.tacit.core.sessionTurns
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.TacitApp
import top.jinso.tacit.sync.*
import top.jinso.tacit.ui.components.*
import java.time.LocalDate

internal enum class SharedAction { EDIT, DELETE, MARK }
internal data class SharedTarget(
    val action: SharedAction, val segment: LocalTimelineItem? = null, val record: TimelineOriginal? = null,
    val initial: IntRange? = null,
) {
    val original get() = record?.body ?: requireNotNull(segment).item.description
    val audio get() = record?.let { isConversation(it.source) } ?: requireNotNull(segment).item.sources.any(::isConversation)

    suspend fun stillVisible(days: Map<LocalDate, LocalTimelineDay>, current: suspend (String) -> TimelineOriginal?): Boolean {
        if (record != null) {
            val latest = current(record.id) ?: return false
            return latest.id == record.id && latest.canManageText && latest.versionId == record.versionId
        }
        val original = requireNotNull(segment)
        return days.values.asSequence().flatMap { it.entries }.any {
            it.key == original.key && it.item.recordIds == original.item.recordIds &&
                it.item.description == original.item.description && it.manageable
        }
    }
}

internal val LocalSharedActions = compositionLocalOf<((SharedTarget) -> Unit)?> { null }

internal val LocalTimelineItem.manageable get() = !item.focus && item.recordIds.isNotEmpty()

@Composable
internal fun SharedSegmentMenu(segment: LocalTimelineItem, dismiss: () -> Unit) {
    val show = LocalSharedActions.current ?: return
    val strings = uiStrings()
    TacitMenu(true, dismiss) {
        DropdownMenuItem(text = { Text(strings.text(R.string.activity_rewrite)) },
            onClick = { dismiss(); show(SharedTarget(SharedAction.EDIT, segment)) })
        DropdownMenuItem(text = { Text(strings.text(R.string.activity_delete), color = tacitColors.attention) },
            onClick = { dismiss(); show(SharedTarget(SharedAction.DELETE, segment)) })
    }
}

@Composable
internal fun SharedActionsButton(
    record: TimelineOriginal? = null, initial: IntRange? = null, segment: LocalTimelineItem? = null, modifier: Modifier = Modifier,
) {
    val show = LocalSharedActions.current ?: return
    if (record?.canManageText != true && segment?.manageable != true) return
    val strings = uiStrings()
    var open by remember(record, segment) { mutableStateOf(false) }
    val label = strings.text(if (segment != null) R.string.activity_actions else R.string.shared_actions)
    Box(modifier) {
        IconButton({ open = true }, Modifier.semantics { contentDescription = label }) {
            Text("•••", color = tacitColors.muted)
        }
        if (open && segment != null) SharedSegmentMenu(segment) { open = false }
        if (open && record != null) {
            fun select(action: SharedAction) { open = false; show(SharedTarget(action, record = record, initial = initial)) }
            TacitMenu(true, { open = false }) {
                DropdownMenuItem(text = { Text(strings.text(R.string.shared_correct)) }, onClick = { select(SharedAction.EDIT) })
                if (record.body.isNotBlank()) DropdownMenuItem(text = { Text(strings.text(R.string.shared_mark)) },
                    onClick = { select(SharedAction.MARK) })
                DropdownMenuItem(text = { Text(strings.text(R.string.delete), color = tacitColors.attention) },
                    onClick = { select(SharedAction.DELETE) })
            }
        }
    }
}

@Composable
internal fun sharedEditDialogs(
    app: TacitApp, grant: SharedGrant?, conflict: SharedWrite?, invalidation: Long,
    timeline: Map<LocalDate, LocalTimelineDay>, notify: (String) -> Unit,
): ((SharedTarget) -> Unit)? {
    val strings = uiStrings()
    val message by rememberUpdatedState(notify)
    LaunchedEffect(app, strings) {
        app.sync.sharedOutcomes.collect {
            message(strings.text(when (it) {
                WriteOutcome.ACCEPTED -> R.string.shared_done
                WriteOutcome.CONFLICT -> R.string.shared_changed
                WriteOutcome.GONE -> R.string.shared_gone
                WriteOutcome.REVOKED -> R.string.shared_denied
                WriteOutcome.REJECTED -> R.string.shared_unavailable
                WriteOutcome.LIMITED -> R.string.shared_limited
            }))
        }
    }
    if (grant == null) return null
    var target by remember(grant) { mutableStateOf<SharedTarget?>(null) }
    var later by remember(grant, conflict?.id) { mutableStateOf(false) }
    val active = target
    if (active != null) {
        // An unrelated withdrawal must not discard text being typed. Hide the old version
        // while confirming this particular record, including on the delete confirmation.
        val withdrawal by app.sync.originalWithdrawal.collectAsState()
        val revision = invalidation to withdrawal
        var checked by remember(active) { mutableStateOf(revision) }
        LaunchedEffect(active, revision) {
            if (checked == revision) return@LaunchedEffect
            val available = try {
                active.stillVisible(timeline) { id ->
                    val ids = setOf(id)
                    app.sync.cachedTimelineOriginals(ids, TimelineOriginalAccess.DETAIL, grant.destination).singleOrNull()
                        ?: app.sync.timelineOriginals(ids, TimelineOriginalAccess.DETAIL, expectedViewer = grant.destination).singleOrNull()
                }
            } catch (cancelled: CancellationException) { throw cancelled }
              catch (_: Exception) { false }
            if (available) checked = revision
            else {
                target = null
                message(strings.text(R.string.shared_changed))
            }
        }
        SharedEditor(app, active, grant, null, notify, visible = checked == revision) { target = null }
    } else if (conflict != null && conflict.grant == grant && !later) {
        // Display the new text alongside the draft. Never turn a failed delete into a fresh delete.
        var refreshed by remember(conflict.id, invalidation) { mutableStateOf<SharedTarget?>(null) }
        var retry by remember(conflict.id) { mutableIntStateOf(0) }
        var unavailable by remember(conflict.id, retry, invalidation) { mutableStateOf(false) }
        val segment = remember(timeline, conflict.id) {
            conflict.segment?.let { key -> timeline.values.asSequence().flatMap { it.entries }.firstOrNull {
                it.key == key && it.item.recordIds == conflict.roots && it.manageable
            } }
        }
        LaunchedEffect(conflict.id, retry, invalidation, segment) {
            try {
                if (conflict.segment == null) {
                    val record = app.sync.timelineOriginals(conflict.roots, TimelineOriginalAccess.DETAIL,
                        expectedViewer = grant.destination).singleOrNull()?.takeIf { it.canManageText }
                    if (record != null) refreshed = SharedTarget(SharedAction.EDIT, record = record)
                } else refreshed = segment?.let { SharedTarget(SharedAction.EDIT, segment = it) }
                unavailable = refreshed == null
            } catch (cancelled: CancellationException) { throw cancelled }
              catch (_: Exception) { unavailable = true }
        }
        val current = refreshed
        if (current != null) SharedEditor(app, current, grant, conflict, notify) { later = true }
        else TacitDialog(
            onDismissRequest = { later = true },
            title = { Text(strings.text(R.string.shared_review)) },
            text = {
                if (unavailable) Text(strings.text(R.string.shared_missing_versions))
                else ProgressLine(Modifier.fillMaxWidth())
            },
            dismissButton = { TextAction(strings.text(R.string.close), { later = true }) },
            confirmButton = {
                if (unavailable) {
                    DiscardSharedDraft(app, conflict)
                    TextAction(strings.text(R.string.retry), { retry++ }, color = tacitColors.accent)
                }
            },
        )
    }
    return remember(grant) { { selected -> target = selected } }
}

/** The first words of a record as they read on its page, without stored clocks and speaker marks. */
private fun deletedWords(record: TimelineOriginal, lang: AppLang, strings: UiStrings): String = when {
    isConversation(record.source) -> readableTranscript(record.body).lineSequence().firstOrNull(String::isNotBlank)
        ?.let { localizeTranscriptLines(it, lang, strings) }
    record.source in agentSessionTools -> sessionTurns(record.body).firstOrNull()?.text ?: record.body
    else -> record.body
}.orEmpty().trim().take(200)

@Composable
private fun DiscardSharedDraft(app: TacitApp, conflict: SharedWrite, enabled: Boolean = true) {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    var confirm by remember(conflict.id) { mutableStateOf(false) }
    TextAction(strings.text(R.string.shared_discard), { confirm = true }, enabled = enabled, color = tacitColors.attention)
    if (confirm) TacitDialog(
        onDismissRequest = { confirm = false },
        title = { Text(strings.text(R.string.shared_discard_title)) },
        text = { Text(strings.text(R.string.shared_discard_detail)) },
        dismissButton = { TextAction(strings.text(R.string.cancel), { confirm = false }) },
        confirmButton = {
            TextAction(strings.text(R.string.shared_discard), { scope.launch { app.sync.cancelConflict(conflict) } },
                color = tacitColors.attention)
        },
    )
}

@Composable
private fun SharedEditor(
    app: TacitApp, target: SharedTarget, grant: SharedGrant, conflict: SharedWrite?, notify: (String) -> Unit,
    visible: Boolean = true, close: () -> Unit,
) {
    val strings = uiStrings()
    val format = uiFormat()
    val scope = rememberCoroutineScope()
    val segment = target.segment
    val record = target.record
    val deleting = target.action == SharedAction.DELETE
    val marking = target.action == SharedAction.MARK
    var busy by remember(target) { mutableStateOf(false) }
    var failed by remember(target) { mutableStateOf(false) }
    var versions by remember(target) { mutableStateOf<Map<String, String>?>(null) }
    var retry by remember(target) { mutableIntStateOf(0) }
    var missing by remember(target, retry) { mutableStateOf(false) }
    LaunchedEffect(grant, target, retry) {
        if (segment != null) {
            try { versions = app.sync.segmentVersions(grant, segment.item.recordIds) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { missing = true }
        }
    }
    var value by remember(target, conflict?.id) {
        val range = target.initial?.let { TextRange(it.first, it.last + 1) }
        mutableStateOf(TextFieldValue(conflict?.text ?: target.original, range ?: TextRange.Zero))
    }
    if (!visible) return
    val start = value.selection.min
    val end = value.selection.max
    val validRange = end - start in 1..4096 && value.text.substring(start, end).isNotBlank()
    var marked by remember(start, end) { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(record, marking, start, end) {
        if (marking && validRange) {
            delay(280)
            try { marked = app.sync.sharedMark(grant, requireNotNull(record), start, end) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { /* Both idempotent operations remain available offline. */ }
        }
    }
    fun dismiss() { if (!busy) close() }
    val text = value.text
    val validation = when {
        deleting || marking -> null
        segment != null && (text.trim().codePointCount(0, text.trim().length) > 160 ||
            text.trim().any { it.code < 32 || it.code == 127 }) -> R.string.shared_description_size
        text.length > 200_000 && text.codePointCount(0, text.length) > 200_000 -> R.string.shared_text_size
        else -> null
    }
    fun submit(highlight: Boolean = true) {
        if (busy) return
        failed = false
        busy = true
        scope.launch {
            try {
                val write = withContext(Dispatchers.Default) {
                    when {
                        segment != null -> SharedWrite.segment(grant, segment, requireNotNull(versions), if (deleting) null else text)
                        marking -> SharedWrite.mark(grant, requireNotNull(record), start, end, highlight)
                        deleting -> SharedWrite.delete(grant, requireNotNull(record))
                        else -> SharedWrite.correct(grant, requireNotNull(record), text)
                    }
                }
                val queued = app.sync.queueSharedWrite(write, conflict?.id)
                close()
                notify(strings.text(if (queued) R.string.shared_queued else R.string.shared_changed))
            } catch (cancelled: CancellationException) { throw cancelled }
              catch (_: Exception) { failed = true }
              finally { busy = false }
        }
    }
    val title = when {
        conflict != null -> R.string.shared_review
        deleting -> if (segment != null) R.string.activity_delete_title else R.string.delete_record_title
        marking -> R.string.shared_mark
        segment != null -> R.string.activity_rewrite_title
        else -> R.string.shared_correct
    }
    TacitDialog(
        onDismissRequest = ::dismiss, title = { Text(strings.text(title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (deleting) {
                    val words = record?.let { deletedWords(it, format.lang, strings) }.orEmpty()
                    if (record == null || words.isEmpty()) Text(segment?.item?.title ?: record?.title.orEmpty(), maxLines = 3)
                    else Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        // A chat keeps one record per message: its title names the chat, only the words name this one.
                        Text(words, color = tacitColors.ink, maxLines = 3, overflow = TextOverflow.Ellipsis)
                        Caption(recordTitle(record.title, record.source, strings).ifBlank { format.sourceName(record.source) })
                    }
                    Text(if (segment == null) strings.text(R.string.shared_remove)
                        else strings.text(R.string.shared_remove_segment, countLabel(segment.item.recordIds.size)))
                    if (target.audio) Text(strings.text(R.string.shared_remove_audio))
                    Text(strings.text(R.string.delete_irreversible))
                } else {
                    if (conflict != null) OutlinedTextField(target.original, {}, Modifier.fillMaxWidth(), readOnly = true,
                        label = { Text(strings.text(R.string.shared_latest)) }, maxLines = 5)
                    if (marking) Text(strings.text(R.string.shared_mark_hint))
                    OutlinedTextField(value, { value = it }, Modifier.fillMaxWidth(), readOnly = marking,
                        label = if (conflict == null) null else ({ Text(strings.text(R.string.shared_draft)) }),
                        minLines = 3, maxLines = if (conflict != null) 5 else 9, enabled = !busy)
                }
                if (validation != null) Text(strings.text(validation), color = tacitColors.attention)
                if (failed) Text(strings.text(R.string.operation_failed), color = tacitColors.attention)
                if (missing) Text(strings.text(R.string.shared_missing_versions), color = tacitColors.attention)
                else if (segment != null && versions == null) ProgressLine(Modifier.fillMaxWidth())
            }
        },
        dismissButton = {
            TextAction(strings.text(R.string.cancel), ::dismiss, enabled = !busy)
            if (conflict != null) DiscardSharedDraft(app, conflict, enabled = !busy)
        },
        confirmButton = {
            if (missing) TextAction(strings.text(R.string.retry), { retry++ }, color = tacitColors.accent)
            else if (marking) {
                if (marked != false && validRange) TextAction(strings.text(R.string.shared_unmark),
                    { submit(false) }, enabled = !busy)
                if (marked != true) TextAction(strings.text(R.string.shared_mark), { submit() },
                    enabled = !busy && validRange, color = tacitColors.accent)
            } else {
                val label = if (deleting) R.string.delete else if (conflict == null) R.string.save else R.string.shared_retry_text
                TextAction(strings.text(label), { submit() }, enabled = !busy && (segment == null || versions != null) &&
                    (deleting || validation == null && text.isNotBlank() && text.trim() != target.original.trim()),
                    color = if (deleting) tacitColors.attention else tacitColors.accent)
            }
        },
    )
}
