package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import android.app.Activity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.input.KeyboardType
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.*
import top.jinso.tacit.data.DEFAULT_AUDIO_RETENTION_DAYS
import top.jinso.tacit.data.MAX_AUDIO_RETENTION_DAYS
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.*
import java.util.concurrent.CompletableFuture

internal data class AccelerationDisplay(
    val status: String?,
    val value: String?,
    val problem: Boolean,
    val needsDownload: Boolean = false,
)

internal fun accelerationDisplay(
    ready: Boolean,
    fallback: Boolean,
    strings: UiStrings,
): AccelerationDisplay = when {
    !ready -> AccelerationDisplay(
        status = strings.text(R.string.acceleration_size),
        value = null,
        problem = false,
        needsDownload = true,
    )
    fallback -> AccelerationDisplay(
        status = strings.text(R.string.acceleration_cpu_fallback),
        value = null,
        problem = true,
    )
    else -> AccelerationDisplay(
        status = null,
        value = strings.text(R.string.acceleration_enabled),
        problem = false,
    )
}

@Composable internal fun SpeechSettings(
    app: TacitApp, notify: (String) -> Unit, resumed: Int, offerUndo: (String, suspend () -> Unit) -> Unit,
) {
    val strings = uiStrings()
    val audio = remember(app) { AudioController(app) }
    var modelsReady by remember { mutableStateOf<Boolean?>(null) }
    val preparation by audio.modelPreparation.collectAsState()
    val download = { startSpeechModelDownload(audio, strings, notify) }
    var accelerationReady by remember { mutableStateOf(false) }
    var accelerationFallback by remember { mutableStateOf(audio.accelerationUsingFallback()) }
    val models = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uri = result.data?.data
        if (result.resultCode == Activity.RESULT_OK && uri != null) {
            runCatching { audio.importModels(uri) }.onFailure { notify(strings.text(R.string.models_preparing)) }
        }
    }
    val owner = LocalActivity.current as? LifecycleOwner
    LaunchedEffect(audio, owner) {
        owner?.lifecycle?.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                val installed = withContext(Dispatchers.IO) { audio.modelsReady() to audio.accelerationReady() }
                modelsReady = installed.first
                accelerationReady = installed.second
                accelerationFallback = audio.accelerationUsingFallback()
                delay(250)
            }
        }
    }
    TranscriptionSettingsPanel(app, audio, preparation, notify)
    SettingsSection {
        SpeechModelsCard(
            modelsReady, if (audio.supportsNpu()) accelerationDisplay(accelerationReady, accelerationFallback, strings) else null,
            preparation, download = download, cancel = audio::cancelModelDownload,
            importFolder = {
                models.launch(android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT_TREE)
                    .putExtra(android.content.Intent.EXTRA_LOCAL_ONLY, true)
                    .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION))
            },
            accelerate = {
                runCatching { audio.downloadAcceleration() }.onFailure { notify(strings.text(R.string.acceleration_prepare_failed)) }
            },
            onRetry = { app.recentOperations.record(DiagnosticButton.RETRY) },
        )
        GroupNote(strings.text(R.string.speech_models_hint))
    }
    SettingsSection { SpeakerSettings(app, audio, resumed, notify, offerUndo) }
}

@Composable
internal fun SpeechModelsCard(
    ready: Boolean?, acceleration: AccelerationDisplay?, preparation: SpeechPreparationState,
    download: () -> Unit, cancel: () -> Unit, importFolder: () -> Unit, accelerate: () -> Unit, onRetry: () -> Unit,
) {
    val strings = uiStrings()
    val available = ready != null && !preparation.busy
    val showTask = preparation.busy || preparation.message != null
    val base = showTask && preparation.target == SpeechModelTarget.Base
    val chip = showTask && preparation.target == SpeechModelTarget.Acceleration
    val retry = preparation.phase == SpeechPreparationPhase.ERROR
    GroupCard(Modifier.preparationEdge((base || chip) && preparation.busy && !preparation.cancelling)) {
        val installed = ready == true
        val stack = LocalDensity.current.fontScale > 1.15f || uiFormat().screenWidthDp < 360
        val status = when {
            base && (retry || preparation.busy) -> null
            ready == false -> strings.text(R.string.models_missing_size, strings.speechModelSize())
            else -> null
        }
        val showDownload = available && !(base && retry)
        val button: @Composable () -> Unit = {
            if (installed) TextAction(strings.text(R.string.download_again), download)
            else PrimaryButton(strings.text(R.string.download), download)
        }
        SettingsRow(strings.text(R.string.base_models), status = status,
            value = if (installed && !available && !base) strings.text(R.string.base_models_ready) else null,
            trailing = button.takeIf { showDownload && !stack })
        if (showDownload && stack) {
            Box(Modifier.padding(start = GroupTextInset, end = GroupTextInset, bottom = 12.dp)) { button() }
        }
        if (base) SpeechPreparationStatus(preparation, cancel, Modifier.modelInset(preparation, belowTitle = true)) {
            onRetry()
            download()
        }
        GroupDivider()
        SettingsRow(
            strings.text(if (installed) R.string.models_replace_folder else R.string.models_import_folder),
            onClick = importFolder.takeIf { available },
        )
        if (acceleration != null) {
            GroupDivider()
            val preparing = chip && (preparation.busy || retry)
            SettingsRow(
                strings.text(R.string.acceleration),
                status = acceleration.status.takeUnless { preparing },
                value = acceleration.value.takeUnless { preparing },
                problem = acceleration.problem && !preparing,
                trailing = if (!preparing && acceleration.needsDownload) {
                    { TonalButton(strings.text(R.string.prepare), accelerate, enabled = installed && available) }
                } else null,
            )
            if (chip) SpeechPreparationStatus(preparation, cancel, Modifier.modelInset(preparation, belowTitle = true)) {
                onRetry()
                accelerate()
            }
        }
    }
}

@Composable
private fun SpeakerSettings(
    app: TacitApp,
    audio: AudioController,
    resumed: Int,
    notify: (String) -> Unit,
    offerUndo: (String, suspend () -> Unit) -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    var speakers by remember { mutableStateOf<List<AudioSpeaker>?>(null) }
    var hasLocalVoice by remember { mutableStateOf(false) }
    var loadFailed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var mineExpanded by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val owner = LocalActivity.current as? LifecycleOwner

    LaunchedEffect(audio, owner, resumed, refresh) {
        suspend fun reload() {
            loadFailed = false
            try {
                val loaded = withContext(Dispatchers.IO) {
                    audio.listSpeakers(includeIgnored = true).get() to audio.hasLocalVoice().get()
                }
                speakers = loaded.first
                hasLocalVoice = loaded.second
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                loadFailed = true
            }
        }
            val lifecycle = owner?.lifecycle
        if (lifecycle != null) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { audio.changes.collectLatest { reload() } }
        } else {
            reload()
        }
    }
    val playingSpeaker by audio.playingSpeaker.collectAsState()
    val toggleSample = rememberSampleToggle(audio, notify)

    fun work(task: () -> CompletableFuture<*>, success: String?, update: Boolean = true) {
        scope.launch {
            busy = true
            try {
                withContext(Dispatchers.IO) { task().get() }
                if (update) refresh++
                success?.let(notify)
            } catch (_: Exception) {
                notify(strings.text(R.string.operation_failed))
            } finally {
                busy = false
            }
        }
    }

    fun rejectCandidate(id: String) {
        if (busy) return
        audio.stopPlayback()
        busy = true
        scope.launch {
            try {
                withContext(Dispatchers.IO) { audio.setIgnored(id, true).get() }
                refresh++
                offerUndo(strings.text(R.string.voice_try_another)) {
                    withContext(Dispatchers.IO) { audio.setIgnored(id, false).get() }
                    refresh++
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                notify(strings.text(R.string.operation_failed))
            } finally {
                busy = false
            }
        }
    }

    fun unmark(id: String) {
        if (busy) return
        audio.stopPlayback()
        busy = true
        scope.launch {
            try {
                val undo = withContext(Dispatchers.IO) { audio.unmarkMe(id).get() }
                refresh++
                offerUndo(strings.text(R.string.voice_unmarked)) {
                    withContext(Dispatchers.IO) { audio.undoUnmarkMe(undo).get() }
                    refresh++
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                notify(strings.text(R.string.operation_failed))
            } finally {
                busy = false
            }
        }
    }

    GroupLabel(strings.text(R.string.my_voice))
    val current = speakers
    when {
        loadFailed -> GroupCard {
            SettingsRow(strings.text(R.string.voices_unavailable)) {
                TextAction(strings.text(R.string.retry), {
                    app.recentOperations.record(DiagnosticButton.RETRY)
                    refresh++
                }, color = tacitColors.accent)
            }
        }
        current == null -> ProgressLine()
        else -> GroupCard {
            val overview = myVoiceOverview(current, hasLocalVoice)
            val mine = overview.confirmed
            @Composable fun mineRow(speaker: AudioSpeaker, title: String, status: String) =
                SettingsRow(title, status = status) {
                    Row {
                        SpeakerPlay(speaker, !busy, playingSpeaker == speaker.id) { toggleSample(speaker.id) }
                        TextAction(strings.text(R.string.voice_not_me), { unmark(speaker.id) }, enabled = !busy)
                    }
                }
            // 好几个声音都被认成“我”时合成一行，点开逐个核对；每个都标上最近出现和说了多久。
            when {
                mine.size == 1 -> mineRow(mine[0], strings.text(R.string.speaker_me), format.speakerStatus(mine[0]))
                mine.size > 1 -> {
                    SettingsRow(
                        strings.text(R.string.speaker_me),
                        status = format.totalSpeechLabel(mine.sumOf { it.seconds }),
                        value = strings.quantity(R.plurals.voice_count, mine.size, countLabel(mine.size)),
                        expanded = mineExpanded,
                        itemCount = mine.size,
                        onClick = { mineExpanded = !mineExpanded },
                    )
                    if (mineExpanded) mine.forEach { speaker ->
                        GroupDivider()
                        mineRow(
                            speaker,
                            speaker.lastSeen?.let { format.lastHeardLabel(it) } ?: strings.text(R.string.earlier_recordings),
                            format.totalSpeechLabel(speaker.seconds),
                        )
                    }
                }
                overview.hasVoiceprint -> SettingsRow(strings.text(R.string.speaker_me))
                overview.candidate != null -> {
                    val candidate = overview.candidate
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    strings.text(R.string.voice_question),
                                    style = MaterialTheme.typography.bodyLarge,
                                    fontWeight = FontWeight.Medium,
                                )
                                Caption(format.speakerStatus(candidate))
                            }
                            SpeakerPlay(candidate, !busy, playingSpeaker == candidate.id) { toggleSample(candidate.id) }
                        }
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            PrimaryButton(strings.text(R.string.voice_yes), {
                                audio.stopPlayback()
                                work({ audio.markMe(candidate.id) }, strings.text(R.string.voice_marked_me))
                            }, enabled = !busy)
                            TonalButton(strings.text(R.string.voice_no), {
                                rejectCandidate(candidate.id)
                            }, enabled = !busy)
                        }
                    }
                }
                overview.skippedCandidateCount > 0 -> SettingsRow(
                    strings.text(R.string.voice_not_confirmed),
                    status = strings.text(R.string.voice_skipped_recovery_hint),
                ) {
                    TextAction(
                        strings.text(R.string.voice_review_skipped),
                        { work({ audio.restoreIgnoredCandidates() }, strings.text(R.string.voice_skipped_restored)) },
                        enabled = !busy,
                    )
                }
                else -> SettingsRow(
                    strings.text(R.string.voice_not_confirmed),
                    status = strings.text(R.string.voice_confirm_on_home_hint),
                )
            }
        }
    }
    GroupNote(strings.text(R.string.my_voice_hint))
}

@Composable
private fun SpeakerPlay(speaker: AudioSpeaker, enabled: Boolean, playing: Boolean, onClick: () -> Unit) {
    val strings = uiStrings()
    IconButton(onClick = onClick, enabled = enabled && (speaker.sampleAvailable || playing)) {
        Icon(if (playing) PhIcons.Pause else PhIcons.Play, if (playing) strings.text(R.string.preview_stop) else strings.text(R.string.preview_play))
    }
}

@Composable
internal fun rememberSampleToggle(audio: AudioController, notify: (String) -> Unit): (String) -> Unit {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    DisposableEffect(audio) { onDispose { audio.stopSamplePlayback() } }
    return { id ->
        val loading = audio.playSample(id)
        scope.launch {
            try { withContext(Dispatchers.IO) { loading.get() } }
            catch (error: CancellationException) { throw error }
            catch (_: Exception) { notify(strings.text(R.string.preview_unavailable)) }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable internal fun AudioStorageSettings(app: TacitApp, notify: (String) -> Unit) {
    val strings = uiStrings()
    val format = uiFormat()
    val audio = remember(app) { AudioController(app) }
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    fun work(errorMessage: Int = R.string.operation_failed, task: suspend () -> Unit) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                task()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                notify(strings.text(errorMessage))
            } finally {
                busy = false
            }
        }
    }
    var storage by remember { mutableStateOf<AudioStorageUsage?>(null) }
    var loadFailed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    val cleanup by audio.cleanupProblem.collectAsState()
    var clear by remember(cleanup, storage?.clearPending, storage?.conversationDeletePending) { mutableStateOf(false) }
    var retentionConfirmation by remember { mutableStateOf<RetentionConfirmation?>(null) }
    var savedDays by remember { mutableIntStateOf(app.prefs.retentionDays) }
    val presets = listOf(3, 7, 30)
    var keepForever by rememberSaveable { mutableStateOf(savedDays == 0) }
    var custom by rememberSaveable { mutableStateOf(savedDays != 0 && savedDays !in presets) }
    var days by rememberSaveable {
        mutableStateOf((savedDays.takeIf { it > 0 } ?: DEFAULT_AUDIO_RETENTION_DAYS).toString())
    }
    fun showSavedRetention() {
        custom = savedDays != 0 && savedDays !in presets
        keepForever = savedDays == 0
        days = (savedDays.takeIf { it > 0 } ?: DEFAULT_AUDIO_RETENTION_DAYS).toString()
    }
    fun cancelRetention() {
        retentionConfirmation = null
        showSavedRetention()
    }
    val owner = LocalActivity.current as? LifecycleOwner
    LaunchedEffect(app, audio, busy, owner, refresh) {
        if (busy) return@LaunchedEffect
        suspend fun reload() {
            try {
                val (currentDays, usage) = withContext(Dispatchers.IO) { audio.retentionSettings().get() }
                val followSaved = localRetentionDays(days, keepForever) == savedDays && currentDays != savedDays
                savedDays = currentDays
                if (followSaved) showSavedRetention()
                storage = usage
                loadFailed = false
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                storage = null
                loadFailed = true
            }
        }
        val lifecycle = owner?.lifecycle
        if (lifecycle != null) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { audio.changes.collectLatest { reload() } }
        } else reload()
    }
    fun saveRetention(change: Int, approvedDeletions: Int = 0) = work {
        retentionConfirmation = confirmLocalRetention(change, approvedDeletions) { days, approved ->
            withContext(Dispatchers.IO) { audio.saveLocalRetention(days, approved).get() }
        }
        if (retentionConfirmation == null) {
            savedDays = change
            showSavedRetention()
            notify(strings.text(R.string.retention_updated))
        }
    }

    // A timeline notice opens this page to finish a deletion. Put that action
    // first so large text never sends the user searching past unrelated settings.
    val finishingClear = storage?.clearPending == true
    val retryPending = finishingClear || storage?.conversationDeletePending == true
    val retryNote = remember { MutableTransitionState(false) }
    retryNote.targetState = retryPending
    var justRetried by remember { mutableStateOf(false) }
    val doubleTapTimeout = LocalViewConfiguration.current.doubleTapTimeoutMillis
    LaunchedEffect(justRetried) {
        if (justRetried) {
            delay(doubleTapTimeout)
            justRetried = false
        }
    }
    val canEdit = !busy && !justRetried && !(retryNote.currentState && !retryPending)
    // Start closing a tall recovery notice while it fades. Only the lower note
    // needs to wait for the retention dialog above it to leave.
    val reduceMotion = LocalReduceMotion.current
    fun removeNotice(behindDialog: Boolean = false): ExitTransition {
        if (reduceMotion) return ExitTransition.None
        val duration = if (behindDialog) Motion.QUICK_MS else Motion.ENTER_MS
        val delay = if (behindDialog) Motion.QUICK_MS else 0
        return fadeOut(Motion.quick()) + shrinkVertically(tween(duration, delay), shrinkTowards = Alignment.Top)
    }
    GroupCard {
        AnimatedVisibility(visibleState = retryNote, enter = EnterTransition.None, exit = removeNotice()) {
            // Keep the old notice wording until the row finishes collapsing.
            val clearing = remember { finishingClear }
            val title = if (clearing) R.string.finish_audio_clear_title else R.string.finish_audio_delete_title
            val hint = if (clearing) R.string.finish_audio_clear_hint else R.string.finish_audio_delete_hint
            val retry = if (clearing) R.string.retry_audio_clear else R.string.activity_delete_retry_audio
            val done = if (clearing) R.string.finish_audio_clear_done else R.string.finish_audio_delete_done
            Column {
                AudioCleanupRetry(strings.text(title), strings.text(hint), strings.text(retry), canEdit && retryPending) {
                    if (justRetried || !retryPending) return@AudioCleanupRetry
                    app.recentOperations.record(DiagnosticButton.RETRY)
                    work(title) {
                        withContext(Dispatchers.IO) { audio.retryClear().get() }
                        justRetried = true
                        notify(strings.text(done))
                    }
                }
                GroupDivider()
            }
        }
        storage?.takeIf { it.storedClips > 0 }?.let {
            SettingsRow(strings.text(R.string.local_recordings), value = strings.quantity(R.plurals.clip_count, it.storedClips, countLabel(it.storedClips)))
            GroupDivider()
        }
        if (storage == null) {
            if (loadFailed) SettingsRow(strings.text(R.string.recordings_unavailable)) {
                TextAction(strings.text(R.string.retry), {
                    app.recentOperations.record(DiagnosticButton.RETRY)
                    refresh++
                }, color = tacitColors.accent)
            }
            else ProgressLine()
        } else Column {
            // A plain list of the usual choices; picking one saves it (and still asks first if it would delete audio).
            val selected = when {
                custom -> -1
                else -> savedDays
            }
            fun choose(value: Int) {
                // The preset may still need confirmation. Keep the saved selection underneath.
                if (value == savedDays) showSavedRetention() else saveRetention(value)
            }
            presets.forEach { preset ->
                RetentionChoice(format.retentionLabel(preset), selected == preset, canEdit) { choose(preset) }
            }
            RetentionChoice(strings.text(R.string.keep_forever), selected == 0, canEdit) { choose(0) }
            RetentionChoice(strings.text(R.string.retention_custom), custom || (selected !in presets && selected != 0), canEdit) {
                custom = true
                keepForever = false
            }
            val entered = localRetentionDays(days, keepForever)
            if (custom || (selected !in presets && selected != 0)) {
                val label = strings.text(R.string.retention_days)
                val width = rememberTextMeasurer().measure(label, MaterialTheme.typography.bodySmall, softWrap = false).size.width
                // Material's floating label reserves just one line above the outline.
                val above = with(LocalDensity.current) { width > (160.dp - 32.dp).roundToPx() }
                FlowRow(
                    Modifier.fillMaxWidth().padding(start = 52.dp, end = 12.dp, bottom = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    if (above) Caption(label, Modifier.fillMaxWidth())
                    OutlinedTextField(
                        days, { days = it.filter(Char::isDigit).take(3) },
                        if (above) Modifier.fillMaxWidth().semantics { contentDescription = label }
                        else Modifier.widthIn(max = 160.dp),
                        label = if (above) null else { { Text(label) } }, singleLine = true,
                        enabled = canEdit, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        isError = days.isNotEmpty() && entered == null,
                        supportingText = if (days.isNotEmpty() && entered == null) {
                            { Text(strings.text(R.string.retention_range, MAX_AUDIO_RETENTION_DAYS)) }
                        } else null,
                    )
                    val change = entered?.takeIf { it != savedDays }
                    if (change != null) TonalButton(strings.text(R.string.save), { saveRetention(change) }, enabled = canEdit)
                }
            }
        }
        if (busy) ProgressLine()
    }
    val restoration by audio.packing.status.collectAsState()
    LaunchedEffect(audio) { audio.packing.load() }
    val cleanupNote = remember { MutableTransitionState(cleanup != null) }
    cleanupNote.targetState = cleanup != null
    // Don't activate a destructive target while the disappearing note is still moving it.
    val actionsBlocked = !canEdit || cleanupNote.targetState || cleanupNote.currentState
    Column(Modifier.fillMaxWidth()) {
        GroupNote(strings.text(R.string.retention_hint))
        if (!retryPending && storage?.journalCleanupPending == true && cleanup == null) {
            GroupNote(strings.text(R.string.recording_cleanup_remaining), Modifier.padding(top = 16.dp))
        }
        // The retention confirmation can settle a separate activity deletion. Let the dialog
        // leave before the controls underneath move, without delaying the actual deletion.
        AnimatedVisibility(visibleState = cleanupNote, enter = EnterTransition.None, exit = removeNotice(behindDialog = true)) {
            GroupNote(strings.text(R.string.timeline_audio_cleanup_wait), Modifier.padding(top = 16.dp))
        }
    }
    InterviewRetentionSettings(audio, app.prefs, !actionsBlocked && !retryPending, notify)
    if (storage?.let { it.canRestore || restoration.phase != RestorePhase.NORMAL } == true) {
        RecordingFormatSettings(restoration, actionsBlocked,
            restore = { work { audio.packing.restore() } },
            resume = { work { audio.packing.resumePacking() } })
    }
    if (!retryPending && storage?.hasOriginals == true) {
        Row(Modifier.fillMaxWidth().padding(top = 16.dp), horizontalArrangement = Arrangement.End) {
            TextAction(strings.text(R.string.delete_local_audio), { clear = true },
                enabled = !actionsBlocked && storage?.canClear == true, color = tacitColors.attention)
        }
    }
    val confirmation = retentionConfirmation
    if (confirmation != null && storage != null) {
        val (change, clips) = confirmation
        TacitDialog(
            onDismissRequest = ::cancelRetention,
            title = { Text(strings.text(R.string.retention_shorten_title, format.retentionLabel(change))) },
            text = { Text(strings.quantity(R.plurals.retention_shorten_message, clips, countLabel(clips))) },
            confirmButton = {
                TextAction(strings.text(R.string.retention_shorten_confirm), {
                    retentionConfirmation = null
                    saveRetention(change, clips)
                }, enabled = !busy, color = tacitColors.attention)
            },
            dismissButton = { TextAction(strings.text(R.string.cancel), ::cancelRetention) },
        )
    }
    if (clear) TacitDialog(
        onDismissRequest = { clear = false },
        title = { Text(strings.text(R.string.delete_local_audio_title)) },
        text = { Text(strings.text(R.string.delete_local_audio_message)) },
        confirmButton = { TextAction(strings.text(R.string.delete), {
            clear = false
            work(R.string.delete_local_audio_incomplete) {
                withContext(Dispatchers.IO) { audio.clearAudio().get() }
                notify(strings.text(R.string.local_audio_deleted))
            }
        }, color = tacitColors.attention) },
        dismissButton = { TextAction(strings.text(R.string.cancel), { clear = false }) },
    )
}

internal data class RetentionConfirmation(val days: Int, val clips: Int)

/** Resubmit the approved count to the controller, which checks it against the current recordings before saving. */
internal suspend fun confirmLocalRetention(
    days: Int, approved: Int, save: suspend (Int, Int) -> Int,
): RetentionConfirmation? = save(days, approved).takeIf { it > 0 }?.let { RetentionConfirmation(days, it) }

/** One choice in the retention list: the whole row is the target, the radio only shows which one is on. */
@Composable
private fun RetentionChoice(label: String, selected: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = GroupTextInset),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        RadioButton(selected, onClick = null, enabled = enabled,
            colors = RadioButtonDefaults.colors(selectedColor = tacitColors.accent))
        Text(label, style = MaterialTheme.typography.bodyLarge)
    }
}

/** Keep the recovery action next to the heading, before a potentially screenful of explanation. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AudioCleanupRetry(title: String, hint: String, action: String, enabled: Boolean, onClick: () -> Unit) {
    val measure = rememberTextMeasurer()
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = GroupTextInset, vertical = 8.dp)) {
        val label = measure.measure(action, MaterialTheme.typography.labelLarge, softWrap = false)
        val fits = with(LocalDensity.current) { label.size.width.toDp() + 24.dp <= maxWidth }
        Column {
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                itemVerticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.padding(end = 8.dp), style = MaterialTheme.typography.titleSmall)
                TextAction(if (fits) action else uiStrings().text(R.string.retry), onClick, enabled, color = tacitColors.accent)
            }
            SettingHint(hint, Modifier.padding(bottom = 4.dp), color = tacitColors.muted)
        }
    }
}

/** Long button labels must not squeeze the recording description into a column of broken words. */
@Composable
private fun AudioStorageActionRow(title: String, status: String, action: String, enabled: Boolean, onClick: () -> Unit) {
    val measure = rememberTextMeasurer()
    val titleWidth = measure.measure(title, MaterialTheme.typography.titleSmall, softWrap = false).size.width
    val labelWidth = measure.measure(action, MaterialTheme.typography.labelLarge, softWrap = false).size.width
    val statusStyle = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading)
    val button: @Composable () -> Unit = { TextAction(action, onClick, enabled, color = tacitColors.accent) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val room = with(LocalDensity.current) {
            val buttonWidth = maxOf(ButtonDefaults.MinWidth, labelWidth.toDp() + 24.dp)
            (maxWidth - GroupTextInset * 2 - 12.dp - buttonWidth).roundToPx()
        }
        val stack = titleWidth > room || measure.measure(status, statusStyle, maxLines = 2,
            constraints = Constraints(maxWidth = room)).hasVisualOverflow
        if (stack) {
            Column {
                SettingsRow(title, status)
                Row(Modifier.fillMaxWidth().padding(horizontal = GroupTextInset).padding(bottom = 4.dp),
                    horizontalArrangement = Arrangement.End) { button() }
            }
        } else SettingsRow(title, status, trailing = button)
    }
}

@Composable
internal fun RecordingFormatSettings(state: AudioRestore, busy: Boolean, restore: () -> Unit, resume: () -> Unit) {
    if (state.phase == RestorePhase.LOADING) return
    val strings = uiStrings()
    var confirm by remember(busy) { mutableStateOf(false) }
    val running = state.phase == RestorePhase.RESTORING
    val normal = state.phase == RestorePhase.NORMAL
    val ready = state.phase == RestorePhase.READY
    val note = when (state.phase) {
        RestorePhase.NORMAL -> R.string.audio_format_packing
        RestorePhase.READY -> R.string.audio_format_ready
        RestorePhase.SPACE -> R.string.audio_format_space
        RestorePhase.INCOMPLETE -> R.string.audio_format_incomplete
        else -> null
    }
    GroupCard {
        val title = strings.text(R.string.audio_format)
        val status = note?.let { strings.text(it) }
            ?: strings.text(R.string.audio_format_progress, state.checked, state.total)
        if (running || ready) SettingsRow(title, status)
        else AudioStorageActionRow(title, status, strings.text(if (normal) R.string.audio_format_restore else R.string.retry),
            enabled = !busy) { if (normal) confirm = true else restore() }
        if (running) ProgressLine()
        if (!normal && !running) {
            GroupDivider()
            SettingsRow(strings.text(R.string.audio_format_resume), onClick = resume.takeUnless { busy })
        }
    }
    if (confirm && normal) TacitDialog(
        onDismissRequest = { confirm = false },
        title = { Text(strings.text(R.string.audio_format_title)) },
        text = { Text(strings.text(R.string.audio_format_message)) },
        confirmButton = {
            TextAction(strings.text(R.string.audio_format_restore), { confirm = false; restore() }, enabled = !busy)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), { confirm = false }) },
    )
}
