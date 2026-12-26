package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import android.app.Activity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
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
    SpeakerSettings(app, audio, resumed, notify, offerUndo)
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
    GroupCard {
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
                        onClick = { mineExpanded = !mineExpanded },
                    )
                    Reveal(mineExpanded) {
                        Column {
                            mine.forEach { speaker ->
                                GroupDivider()
                                mineRow(
                                    speaker,
                                    speaker.lastSeen?.let { format.lastHeardLabel(it) } ?: strings.text(R.string.earlier_recordings),
                                    format.totalSpeechLabel(speaker.seconds),
                                )
                            }
                        }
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
    fun work(task: suspend () -> Unit) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                task()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                notify(strings.text(R.string.operation_failed))
            } finally {
                busy = false
            }
        }
    }
    var storage by remember { mutableStateOf<AudioStorageUsage?>(null) }
    var loadFailed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    var clear by remember { mutableStateOf(false) }
    var retentionConfirmation by remember { mutableStateOf<RetentionConfirmation?>(null) }
    var savedDays by remember { mutableIntStateOf(app.prefs.retentionDays) }
    var keepForever by rememberSaveable { mutableStateOf(savedDays == 0) }
    var custom by rememberSaveable { mutableStateOf(savedDays != 0 && savedDays !in listOf(3, 7, 30)) }
    var days by rememberSaveable {
        mutableStateOf((savedDays.takeIf { it > 0 } ?: DEFAULT_AUDIO_RETENTION_DAYS).toString())
    }
    val owner = LocalActivity.current as? LifecycleOwner
    LaunchedEffect(app, audio, busy, owner, refresh) {
        if (busy) return@LaunchedEffect
        suspend fun reload() {
            try {
                val (currentDays, usage) = withContext(Dispatchers.IO) { audio.retentionSettings().get() }
                if (localRetentionDays(days, keepForever) == savedDays && currentDays != savedDays) {
                    keepForever = currentDays == 0
                    days = (currentDays.takeIf { it > 0 } ?: DEFAULT_AUDIO_RETENTION_DAYS).toString()
                }
                savedDays = currentDays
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
            notify(strings.text(R.string.retention_updated))
        }
    }

    GroupCard {
        storage?.takeIf { it.clips > 0 }?.let {
            SettingsRow(strings.text(R.string.local_recordings), value = strings.quantity(R.plurals.clip_count, it.clips, countLabel(it.clips)))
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
            val presets = listOf(3, 7, 30)
            val selected = when {
                custom -> -1
                else -> savedDays
            }
            fun choose(value: Int) {
                custom = false
                keepForever = value == 0
                if (value > 0) days = value.toString()
                if (value != savedDays) saveRetention(value)
            }
            presets.forEach { preset ->
                RetentionChoice(format.retentionLabel(preset), selected == preset, !busy) { choose(preset) }
            }
            RetentionChoice(strings.text(R.string.keep_forever), selected == 0, !busy) { choose(0) }
            RetentionChoice(strings.text(R.string.retention_custom), custom || (selected !in presets && selected != 0), !busy) {
                custom = true
                keepForever = false
            }
            val entered = localRetentionDays(days, keepForever)
            Reveal(custom || (selected !in presets && selected != 0)) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 52.dp, end = 12.dp, bottom = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    OutlinedTextField(
                        days, { days = it.filter(Char::isDigit).take(3) },
                        Modifier.widthIn(max = 160.dp), label = { Text(strings.text(R.string.retention_days)) }, singleLine = true,
                        enabled = !busy, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        isError = days.isNotEmpty() && entered == null,
                        supportingText = if (days.isNotEmpty() && entered == null) {
                            { Text(strings.text(R.string.retention_range, MAX_AUDIO_RETENTION_DAYS)) }
                        } else null,
                    )
                    val change = entered?.takeIf { it != savedDays }
                    if (change != null) TonalButton(strings.text(R.string.save), { saveRetention(change) }, enabled = !busy)
                }
            }
        }
        if (busy) ProgressLine()
    }
    GroupNote(strings.text(R.string.retention_hint))
    val restoration by audio.packing.status.collectAsState()
    LaunchedEffect(audio) { audio.packing.load() }
    if (storage != null && (storage!!.clips > 0 || storage!!.packedModels || restoration.phase != RestorePhase.NORMAL)) {
        RecordingFormatSettings(restoration, busy,
            restore = { work { audio.packing.restore() } },
            resume = { work { audio.packing.resumePacking() } })
    }
    if (storage?.canClear == true) {
        Row(Modifier.fillMaxWidth().padding(top = 16.dp), horizontalArrangement = Arrangement.End) {
            TextAction(strings.text(R.string.delete_local_audio), { clear = true }, enabled = !busy, color = tacitColors.attention)
        }
    }
    val confirmation = retentionConfirmation
    if (confirmation != null && storage != null) {
        val (change, clips) = confirmation
        TacitDialog(
            onDismissRequest = { retentionConfirmation = null },
            title = { Text(strings.text(R.string.retention_shorten_title)) },
            text = { Text(strings.quantity(R.plurals.retention_shorten_message, clips, countLabel(clips))) },
            confirmButton = {
                TextAction(strings.text(R.string.retention_shorten_confirm), {
                    retentionConfirmation = null
                    saveRetention(change, clips)
                }, enabled = !busy, color = tacitColors.attention)
            },
            dismissButton = { TextAction(strings.text(R.string.cancel), { retentionConfirmation = null }) },
        )
    }
    if (clear) TacitDialog(
        onDismissRequest = { clear = false },
        title = { Text(strings.text(R.string.delete_local_audio_title)) },
        text = { Text(strings.text(R.string.delete_local_audio_message)) },
        confirmButton = { TextAction(strings.text(R.string.delete), {
            clear = false
            work {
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

@Composable
internal fun RecordingFormatSettings(state: AudioRestore, busy: Boolean, restore: () -> Unit, resume: () -> Unit) {
    if (state.phase == RestorePhase.LOADING) return
    val strings = uiStrings()
    var confirm by remember { mutableStateOf(false) }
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
    Spacer(Modifier.height(16.dp))
    GroupCard {
        SettingsRow(strings.text(R.string.audio_format),
            status = note?.let { strings.text(it) }
                ?: strings.text(R.string.audio_format_progress, state.checked, state.total)) {
            if (!running && !ready) TextAction(
                strings.text(if (normal) R.string.audio_format_restore else R.string.retry),
                { if (normal) confirm = true else restore() }, enabled = !busy, color = tacitColors.accent)
        }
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
