package top.jinso.tacit.ui

import top.jinso.tacit.R
import android.app.Activity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.*
import top.jinso.tacit.data.DEFAULT_AUDIO_RETENTION_DAYS
import top.jinso.tacit.data.MAX_AUDIO_RETENTION_DAYS
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.*
import java.util.concurrent.CompletableFuture

/** Model controls live only in Settings; opening this page never starts a download. */
internal data class AccelerationDisplay(
    val status: String?,
    val value: String?,
    val problem: Boolean,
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
    var preparation by remember { mutableStateOf(audio.modelPreparation()) }
    var accelerationReady by remember { mutableStateOf(false) }
    var accelerationFallback by remember { mutableStateOf(audio.accelerationUsingFallback()) }
    val models = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uri = result.data?.data
        if (result.resultCode == Activity.RESULT_OK && uri != null) {
            runCatching { audio.importModels(uri) }.onFailure { notify(strings.text(R.string.models_preparing)) }
            preparation = audio.modelPreparation()
        }
    }
    val owner = LocalActivity.current as? LifecycleOwner
    LaunchedEffect(audio, owner) {
        owner?.lifecycle?.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                val installed = withContext(Dispatchers.IO) { audio.modelsReady() to audio.accelerationReady() }
                modelsReady = installed.first
                accelerationReady = installed.second
                preparation = audio.modelPreparation()
                accelerationFallback = audio.accelerationUsingFallback()
                delay(250)
            }
        }
    }
    GroupCard {
        SettingsRow(strings.text(R.string.speech_models), status = if (modelsReady == false) strings.text(R.string.models_missing_size) else null,
            problem = modelsReady == false) {
            if (modelsReady != null && !preparation.busy) {
                val download = {
                    runCatching { audio.downloadModels() }.onFailure { notify(strings.text(R.string.models_preparing)) }
                    preparation = audio.modelPreparation()
                }
                if (modelsReady == true) TonalButton(strings.text(R.string.download_again), download)
                else PrimaryButton(strings.text(R.string.models_download), download)
            }
        }
        if (preparation.busy || preparation.message != null) {
            GroupDivider()
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val message = preparation.message?.resolve(strings)
                if (preparation.busy) {
                    if (preparation.phase == SpeechPreparationPhase.DOWNLOADING) {
                        val fraction = (preparation.receivedBytes.toFloat() / preparation.totalBytes.coerceAtLeast(1))
                            .coerceIn(0f, 1f)
                        // Progress is polled every 250 ms; following it smoothly keeps the bar from stepping.
                        val progress by animateFloatAsState(
                            fraction, Motion.polled(), label = "download",
                        )
                        LinearProgressIndicator(
                            progress = { progress },
                            modifier = Modifier.fillMaxWidth(),
                            color = tacitColors.accent,
                            trackColor = tacitColors.fill,
                        )
                    } else ProgressLine()
                }
                if (message != null) {
                    val label = if (preparation.phase == SpeechPreparationPhase.DOWNLOADING &&
                        !preparation.cancelling && preparation.receivedBytes > 0L
                    ) {
                        val percent = (preparation.receivedBytes * 100 / preparation.totalBytes.coerceAtLeast(1)).coerceIn(0, 100)
                        strings.text(R.string.model_download_progress, message, percent)
                    } else message
                    Caption(label, color = if (preparation.phase == SpeechPreparationPhase.ERROR) tacitColors.attention else tacitColors.muted)
                }
                if (preparation.busy && preparation.phase != SpeechPreparationPhase.IMPORTING) {
                    TextAction(
                        if (preparation.cancelling) strings.text(R.string.cancelling) else strings.text(R.string.download_cancel),
                        { audio.cancelModelDownload(); preparation = audio.modelPreparation() },
                        enabled = preparation.canCancel,
                    )
                }
            }
        }
        GroupDivider()
        val canImport = modelsReady != null && !preparation.busy
        SettingsRow(
            if (modelsReady == true) strings.text(R.string.models_replace_folder) else strings.text(R.string.models_import_folder),
            status = if (modelsReady == false) strings.text(R.string.models_import_folder_hint) else null,
            onClick = if (canImport) {{
                models.launch(android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT_TREE)
                    .putExtra(android.content.Intent.EXTRA_LOCAL_ONLY, true)
                    .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION))
            }} else null,
        )
        if (audio.supportsNpu()) {
            GroupDivider()
            val display = accelerationDisplay(accelerationReady, accelerationFallback, strings)
            SettingsRow(
                strings.text(R.string.acceleration),
                status = display.status,
                value = display.value,
                problem = display.problem,
                trailing = if (!accelerationReady) {
                    {
                        TonalButton(strings.text(R.string.prepare), {
                            runCatching { audio.downloadAcceleration() }.onFailure { notify(strings.text(R.string.acceleration_prepare_failed)) }
                            preparation = audio.modelPreparation()
                        }, enabled = modelsReady == true && canImport)
                    }
                } else null,
            )
        }
    }
    GroupNote(strings.text(R.string.speech_models_hint))
    SpeakerSettings(app, audio, resumed, notify, offerUndo)
}

@OptIn(ExperimentalLayoutApi::class)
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
    var macVoice by remember { mutableStateOf(false) }
    var loadFailed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var mineExpanded by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val owner = LocalActivity.current as? LifecycleOwner

    LaunchedEffect(app, audio, owner, resumed, refresh) {
        val vault = withContext(Dispatchers.IO) { runCatching { app.vault }.getOrNull() }
        suspend fun reload() {
            loadFailed = false
            try {
                val loaded = withContext(Dispatchers.IO) {
                    audio.listSpeakers(includeIgnored = true).get() to audio.macVoiceKnown().get()
                }
                speakers = loaded.first
                macVoice = loaded.second
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                loadFailed = true
            }
        }
        val stream = if (vault != null) merge(audio.changes, vault.changes, vault.syncChanges) else audio.changes
        val lifecycle = owner?.lifecycle
        if (lifecycle != null) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { stream.collectLatest { reload() } }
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
        loadFailed -> GroupCard { SettingsRow(strings.text(R.string.voices_unavailable)) }
        current == null -> ProgressLine()
        else -> GroupCard {
            val overview = myVoiceOverview(current, macVoice)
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
                overview.syncedFromMac -> SettingsRow(
                    strings.text(R.string.speaker_me),
                    status = strings.text(R.string.voice_synced_from_mac),
                )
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
        Icon(if (playing) Icons.Outlined.Pause else Icons.Outlined.PlayArrow, if (playing) strings.text(R.string.preview_stop) else strings.text(R.string.preview_play))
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
    val format = uiFormat()
    val strings = uiStrings()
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
    var clear by remember { mutableStateOf(false) }
    var retentionConfirmation by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    var savedDays by remember { mutableIntStateOf(app.prefs.retentionDays) }
    var keepForever by rememberSaveable { mutableStateOf(savedDays == 0) }
    var days by rememberSaveable {
        mutableStateOf((savedDays.takeIf { it > 0 } ?: DEFAULT_AUDIO_RETENTION_DAYS).toString())
    }
    var macDays by remember { mutableStateOf<Int?>(null) }
    val owner = LocalActivity.current as? LifecycleOwner
    LaunchedEffect(app, audio, busy, owner) {
        if (busy) return@LaunchedEffect
        suspend fun reload() {
            try {
                val (retention, usage) = withContext(Dispatchers.IO) { audio.retentionSettings().get() }
                macDays = retention
                storage = usage
                savedDays = app.prefs.retentionDays
                loadFailed = false
                if (retention != null) retentionConfirmation = null
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                storage = null
                loadFailed = true
            }
        }
        val vault = withContext(Dispatchers.IO) { runCatching { app.vault }.getOrNull() }
        val lifecycle = owner?.lifecycle
        if (vault != null && lifecycle != null) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                merge(audio.changes, vault.syncChanges).collectLatest { reload() }
            }
        } else reload()
    }
    fun saveRetention(change: Int, approvedDeletions: Int = 0) = work {
        val deletions = withContext(Dispatchers.IO) { audio.saveLocalRetention(change, approvedDeletions).get() }
        if (deletions > 0) {
            retentionConfirmation = change to deletions
        } else {
            savedDays = change
            notify(strings.text(R.string.retention_updated))
        }
    }

    GroupCard {
        storage?.takeIf { it.clips > 0 }?.let {
            SettingsRow(strings.text(R.string.local_recordings), value = strings.quantity(R.plurals.clip_count, it.clips, countLabel(it.clips)))
            GroupDivider()
        }
        val syncedDays = macDays
        if (storage == null) {
            if (loadFailed) GroupNote(strings.text(R.string.operation_failed), color = tacitColors.attention)
            else ProgressLine()
        } else if (syncedDays != null) {
            SettingsRow(strings.text(R.string.retention_period), status = strings.text(R.string.follows_mac), value = format.retentionLabel(syncedDays))
        } else Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .toggleable(value = keepForever, enabled = !busy, role = Role.Checkbox) { keepForever = it },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Checkbox(
                    checked = keepForever, onCheckedChange = null, enabled = !busy,
                    colors = CheckboxDefaults.colors(checkedColor = tacitColors.accent, checkmarkColor = tacitColors.onAccent),
                )
                Text(strings.text(R.string.keep_forever))
            }
            val entered = localRetentionDays(days, keepForever)
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                if (!keepForever) OutlinedTextField(
                    days, { days = it.filter(Char::isDigit).take(3) },
                    Modifier.widthIn(max = 180.dp), label = { Text(strings.text(R.string.retention_days)) }, singleLine = true,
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
        if (busy) ProgressLine()
    }
    GroupNote(strings.text(R.string.retention_hint))
    if (storage?.canClear == true) {
        Row(Modifier.fillMaxWidth().padding(top = 16.dp), horizontalArrangement = Arrangement.End) {
            TextAction(strings.text(R.string.delete_local_audio), { clear = true }, enabled = !busy, color = tacitColors.attention)
        }
    }
    val confirmation = retentionConfirmation
    if (confirmation != null && storage != null && macDays == null) {
        val (change, clips) = confirmation
        AlertDialog(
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
    if (clear) AlertDialog(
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
