package top.jinso.tacit.ui

import top.jinso.tacit.ui.components.PhIcons

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.audio.AudioCleanupProblem
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.AudioPolicy
import top.jinso.tacit.audio.ManualTranscriptionStatus
import top.jinso.tacit.audio.UntranscribedInfo
import top.jinso.tacit.audio.UntranscribedInfo.State
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.audio.conversationPlaybackKey
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.GroupCard
import top.jinso.tacit.ui.components.NoticeRow
import top.jinso.tacit.ui.components.TextAction
import top.jinso.tacit.ui.components.TonalButton

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun UntranscribedAudioSheet(
    scenes: List<AudioConversationRow>,
    voice: MyVoiceOverview,
    modelsReady: Boolean,
    busy: Boolean,
    playingKey: String?,
    statuses: Map<String, ManualTranscriptionStatus>,
    statusMessage: String?,
    onTogglePlay: (String) -> Unit,
    onTranscribe: (AudioConversationRow) -> Unit,
    onRetry: (AudioConversationRow) -> Unit,
    onDelete: (AudioConversationRow) -> Unit,
    onDismiss: () -> Unit,
    expiring: Map<String, Long> = emptyMap(),
    cleanup: AudioCleanupProblem? = null,
    onShowCleanup: () -> Unit = {},
    reviewDeletion: (() -> Unit)? = null,
) {
    val format = uiFormat()
    val strings = uiStrings()
    // Both clock labels can still show the same minute. Use the same visible
    // duration on the sheet and when explaining why a confirmation expired.
    fun AudioConversationRow.duration(): String? {
        val elapsed = (untranscribedEnd ?: end) - (untranscribedStart ?: start)
        if (elapsed <= 0) return null
        if (elapsed >= 60_000L) return format.durationLabel(elapsed)
        val seconds = ((elapsed + 500) / 1000).toInt().coerceAtLeast(1)
        return strings.quantity(R.plurals.sample_seconds, seconds, countLabel(seconds))
    }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    // A failed read can leave the last successful list on screen. Only an unknown range permits scoped reads.
    val blocked = cleanup == AudioCleanupProblem.RETRY
    val canDelete = cleanup == null && reviewDeletion == null
    var pendingDelete by remember(canDelete) { mutableStateOf<AudioConversationRow?>(null) }
    val context = LocalContext.current
    val audio = remember(context) { AudioController(context) }
    val active by audio.transcribing.collectAsState()
    var retryRejection by remember(cleanup) { mutableStateOf<Int?>(null) }
    LaunchedEffect(audio, cleanup) {
        if (!blocked) audio.retryTranscriptionRejected.collect { retryRejection = it }
    }

    TacitSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    strings.text(R.string.untranscribed_audio_title),
                    style = MaterialTheme.typography.titleLarge,
                    color = tacitColors.ink,
                )
                val rejection = retryRejection
                if (rejection != null) {
                    Caption(strings.text(rejection), color = tacitColors.attention)
                } else if (!blocked && !statusMessage.isNullOrBlank()) {
                    Caption(statusMessage, color = tacitColors.accent)
                }
            }

            // At large font sizes the notice alone can be taller than the sheet. Keep it scrollable.
            val recordings = rememberLazyListState()
            LaunchedEffect(cleanup, canDelete) {
                if (!canDelete) recordings.scrollToItem(0)
            }
            LazyColumn(
                Modifier.fillMaxWidth().weight(1f, fill = false),
                state = recordings,
                verticalArrangement = Arrangement.spacedBy(12.dp),
                contentPadding = PaddingValues(bottom = 4.dp),
            ) {
                if (cleanup != null) item {
                    AudioCleanupNotice(strings.text(if (blocked) R.string.untranscribed_cleanup_blocked
                        else R.string.untranscribed_cleanup_delete_blocked), onShowCleanup)
                } else if (reviewDeletion != null) item {
                    NoticeRow(strings.text(R.string.finish_audio_delete_title), reviewDeletion)
                }
                items(scenes, key = { it.conversationId }) { scene ->
                    val isPlaying = playingKey == conversationPlaybackKey(scene.conversationId)
                    val manualStatus = statuses[scene.conversationId]
                    val playable = scene.untranscribedAudioAvailable
                    val canConfirm = playable && scene.untranscribedClipIds.isNotEmpty()
                    val info = scene.untranscribedInfo
                    val empty = info?.state == State.NO_WORDS || scene.callWithoutText
                    val running = active == scene.conversationId || manualStatus == ManualTranscriptionStatus.RUNNING
                    val failed = !running && scene.transcribePending &&
                        (manualStatus == ManualTranscriptionStatus.FAILED || info?.state == State.FAILED)
                    val clipStart = scene.untranscribedStart ?: scene.start
                    val clipEnd = scene.untranscribedEnd ?: scene.end
                    GroupCard {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(
                                        format.timeRangeLabel(clipStart, clipEnd),
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = FontWeight.Medium,
                                        color = tacitColors.ink,
                                    )
                                    scene.duration()?.let { Caption(it) }
                                }
                                if (isPlaying || playable && !blocked) {
                                    IconButton(
                                        onClick = {
                                            retryRejection = null
                                            onTogglePlay(scene.conversationId)
                                        },
                                        enabled = isPlaying || !busy,
                                    ) {
                                        Icon(
                                            if (isPlaying) PhIcons.Pause else PhIcons.Play,
                                            if (isPlaying) strings.text(R.string.preview_stop) else strings.text(R.string.preview_play),
                                            tint = if (isPlaying) tacitColors.accent else tacitColors.ink,
                                        )
                                    }
                                }
                            }
                            val said = info?.ownWords.orEmpty()
                            if (said.isNotEmpty()) Text(said.joinToString("\n") { it.text },
                                style = readingTextStyle, color = tacitColors.readingBody)
                            scene.callWarning?.let { Caption(strings.text(it.message), color = tacitColors.attention) }
                            expiring[scene.conversationId]?.let { deadline ->
                                Caption(strings.text(R.string.untranscribed_due, format.dateAndClock(deadline)),
                                    color = tacitColors.attention)
                            }
                            if (!blocked && !running && canConfirm && !scene.transcribePending) {
                                when {
                                    empty || scene.userConfirmed -> Caption(strings.text(R.string.untranscribed_no_speech))
                                    else -> Caption(untranscribedExplanation(modelsReady, voice, info, strings))
                                }
                            }
                            if (!blocked) Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(Modifier.weight(1f)) {
                                    when {
                                        failed -> Column(
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Caption(
                                                strings.text(R.string.untranscribed_transcribe_failed),
                                                color = tacitColors.attention,
                                            )
                                            // A clip that failed before any speech was found has nothing to play yet,
                                            // but its audio is still there to analyze again.
                                            if (scene.untranscribedClipIds.isNotEmpty()) {
                                                TonalButton(
                                                    strings.text(R.string.retry),
                                                    onClick = {
                                                        retryRejection = null
                                                        onRetry(scene)
                                                    },
                                                    enabled = !busy,
                                                )
                                            }
                                        }
                                        running || info?.state == State.TRANSCRIBING -> Caption(
                                            strings.text(R.string.untranscribed_transcribing),
                                            color = tacitColors.accent,
                                        )
                                        info?.state == State.RETRYING && modelsReady -> Caption(
                                            strings.text(R.string.untranscribed_retrying),
                                        )
                                        scene.transcribePending -> Caption(
                                            strings.text(
                                                if (modelsReady) R.string.untranscribed_queued
                                                else R.string.untranscribed_waiting_models,
                                            ),
                                            color = tacitColors.accent,
                                        )
                                        scene.callWithoutText || scene.userConfirmed && !empty -> Unit
                                        canConfirm -> TonalButton(
                                            strings.text(if (empty) R.string.retry else R.string.transcribe_this_clip),
                                            onClick = {
                                                retryRejection = null
                                                onTranscribe(scene)
                                            },
                                            enabled = !busy,
                                        )
                                        else -> Caption(strings.text(R.string.untranscribed_expired))
                                    }
                                }
                                if (canDelete) TextAction(
                                    strings.text(R.string.delete),
                                    onClick = { pendingDelete = scene },
                                    enabled = !busy,
                                    color = tacitColors.attention,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    val target = pendingDelete
    if (target != null) {
        // Keep the same dialog window and scrim. A change invalidates this confirmation
        // even if the original list comes back before the user returns to the sheet.
        val current = scenes.firstOrNull { it.conversationId == target.conversationId }
        var invalidated by remember(target) { mutableStateOf(false) }
        val changed = invalidated || current == null || current.untranscribedClipIds.toSet() != target.untranscribedClipIds.toSet() ||
            (current.untranscribedStart ?: current.start) != (target.untranscribedStart ?: target.start) ||
            (current.untranscribedEnd ?: current.end) != (target.untranscribedEnd ?: target.end) ||
            current.untranscribedInfo?.ownWords != target.untranscribedInfo?.ownWords
        if (changed && !invalidated) SideEffect { invalidated = true }
        val time = format.timeRangeLabel(target.untranscribedStart ?: target.start, target.untranscribedEnd ?: target.end)
        TacitDialog(
            onDismissRequest = { pendingDelete = null },
            title = {
                Text(if (changed) strings.text(R.string.untranscribed_changed)
                    else strings.text(R.string.delete_untranscribed_title, time))
            },
            text = {
                if (changed) {
                    val before = target.duration()
                    val after = current?.duration()
                    Text(if (before != null && after != null && before != after)
                        strings.text(R.string.delete_changed_duration, before, after)
                    else strings.text(R.string.delete_changed_check))
                } else {
                    Text(strings.text(if (target.untranscribedInfo?.ownWords.isNullOrEmpty())
                        R.string.delete_untranscribed_message else R.string.delete_untranscribed_own_words))
                }
            },
            confirmButton = {
                if (changed) TextAction(strings.text(R.string.delete_changed_back), { pendingDelete = null })
                else TextAction(
                    strings.text(R.string.delete),
                    onClick = {
                        pendingDelete = null
                        retryRejection = null
                        onDelete(target)
                    },
                    enabled = !busy,
                    color = tacitColors.attention,
                )
            },
            dismissButton = {
                if (!changed) TextAction(strings.text(R.string.cancel), onClick = { pendingDelete = null })
            },
        )
    }
}

// State can change between recording and viewing. Describe the current gate, never guess a past failure.
internal fun untranscribedExplanation(modelsReady: Boolean, voice: MyVoiceOverview,
    info: UntranscribedInfo?, strings: UiStrings): String {
    val reason = untranscribedReason(modelsReady, voice)
    val heard = info?.mySpeechMillis ?: 0
    return when {
        reason != R.string.untranscribed_presence -> strings.text(reason)
        info?.ownWords?.isNotEmpty() == true && !AudioPolicy.mePresent(heard / 1_000.0) ->
            strings.text(R.string.untranscribed_own_words, (heard / 1_000).coerceAtLeast(1))
        heard in 1L..999L -> strings.text(R.string.untranscribed_voice_brief)
        heard >= 1_000L && !AudioPolicy.mePresent(heard / 1_000.0) ->
            strings.text(R.string.untranscribed_voice_duration, heard / 1_000)
        else -> strings.text(reason)
    }
}

internal fun untranscribedReason(modelsReady: Boolean, voice: MyVoiceOverview) = when {
    !modelsReady -> R.string.untranscribed_waiting_models
    voice.confirmed.isNotEmpty() || voice.hasVoiceprint -> R.string.untranscribed_presence
    voice.candidate != null -> R.string.untranscribed_confirm
    else -> R.string.untranscribed_voice_sample
}
