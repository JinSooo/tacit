package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.data.UpdateCheck.Manual
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.MacStatus
import top.jinso.tacit.ui.components.*
import top.jinso.tacit.ui.onboarding.*

/** No rationale can mean either dismissal or a blocked request. Never promise what the OS will do next. */
@Composable
internal fun rememberPermissionRecovery(notify: (String) -> Unit): (String, String) -> Unit {
    val activity = LocalActivity.current ?: return { _, _ -> }
    val strings = uiStrings()
    var explanation by rememberSaveable { mutableStateOf<String?>(null) }
    explanation?.let { message ->
        TacitDialog(
            onDismissRequest = { explanation = null },
            title = { Text(message) },
            text = { Text(strings.text(R.string.permission_blocked_hint)) },
            confirmButton = {
                TextAction(strings.text(R.string.go_to_system_settings), {
                    explanation = null
                    openSystemPage(activity, SystemPage.APP, notify)
                })
            },
            dismissButton = { TextAction(strings.text(R.string.cancel), { explanation = null }) },
        )
    }
    return { permission, denied ->
        if (activity.shouldShowRequestPermissionRationale(permission)) notify(denied)
        else explanation = denied
    }
}

@Composable
internal fun SettingsPage(
    app: TacitApp,
    resumed: Int,
    notify: (String) -> Unit,
    offerUndo: (String, suspend () -> Unit) -> Unit,
    selected: String?,
    setRoute: (String?) -> Unit,
    onClose: () -> Unit,
    health: CollectionHealth?,
    mac: MacStatus?,
    refreshHealth: () -> Unit,
) {
    val strings = uiStrings()
    var pages by rememberSaveable { mutableStateOf<List<String>>(emptyList()) }
    // The host keeps only the page on screen; the ones under it are remembered here.
    val stack = SettingsStack(pages).showing(selected)
    val activity = LocalActivity.current ?: return
    val recoverPermission = rememberPermissionRecovery(notify)
    var pendingPermission by rememberSaveable { mutableStateOf<String?>(null) }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        if (pendingPermission == Sources.AUDIO) {
            app.captureState.microphoneChanged(activity, decisionReturned = Manifest.permission.RECORD_AUDIO in result)
        }
        refreshHealth()
        val granted = when (pendingPermission) {
            Sources.AUDIO -> activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            else -> app.getSystemService(NotificationManager::class.java).areNotificationsEnabled()
        }
        val requested = when {
            pendingPermission == Sources.AUDIO -> Manifest.permission.RECORD_AUDIO
            Build.VERSION.SDK_INT >= 33 -> Manifest.permission.POST_NOTIFICATIONS
            else -> null
        }
        // 被永久拒绝后系统不再弹框，直接打开系统设置让人手动开，免得“允许”变成点了没反应的按钮。
        if (!granted && pendingPermission == Sources.AUDIO) {
            recoverPermission(Manifest.permission.RECORD_AUDIO, strings.text(R.string.microphone_ungranted))
        } else if (!granted && (requested == null || !activity.shouldShowRequestPermissionRationale(requested))) {
            openSystemPage(activity, SystemPage.NOTIFICATIONS, notify)
        } else notify(if (granted) strings.text(R.string.permissions_updated) else strings.text(R.string.permission_missing_hint))
        pendingPermission = null
    }
    fun requestMicrophone() {
        pendingPermission = Sources.AUDIO
        permission.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
    }
    fun requestNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            pendingPermission = "tacit.notifications"
            permission.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
        } else openSystemPage(activity, SystemPage.NOTIFICATIONS, notify)
    }
    fun move(next: SettingsStack) {
        pages = next.pages.toList()
        setRoute(next.current)
    }
    fun back() = move(stack.back())
    val version by app.vault.changes.collectAsState()
    var modelRetry by remember { mutableIntStateOf(0) }
    val summary by rememberLibraryRead(app, version, modelRetry) { app.vault.summaryModel() }
    fun retrySummary() {
        app.recentOperations.record(DiagnosticButton.RETRY)
        modelRetry++
    }
    val recording = rememberRecordingSettings(app, health, resumed, selected, summary, ::retrySummary)
    val homeScroll = rememberScrollState()
    val calls = activity as? top.jinso.tacit.MainActivity
    LaunchedEffect(calls?.callTrialOpen, selected) {
        if (calls?.callTrialOpen == true && selected == null) {
            homeScroll.scrollTo(0)
            calls.callTrialOpen = false
        }
    }
    val title = when (selected) {
        Sources.AUDIO -> strings.text(R.string.microphone)
        SettingsRoutes.RETENTION -> {
            val full = strings.text(R.string.audio_retention)
            val style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold)
            val available = with(LocalDensity.current) { (uiFormat().screenWidthDp.coerceAtMost(680) - 72).dp.roundToPx() }
            if (rememberTextMeasurer().measure(full, style, softWrap = false).size.width > available)
                strings.text(R.string.audio_retention_short) else full
        }
        else -> SettingsRoutes.title(selected, strings, mac?.takeUnless { it.removed }?.name) ?: strings.text(R.string.settings)
    }
    BackHandler(LocalContentActive.current) { if (selected != null) back() else onClose() }
    val dispatcher = LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher
    Box(Modifier.fillMaxSize().background(tacitColors.paper).imePadding(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 680.dp).fillMaxSize()) {
            PageBar(title, onBack = {
                // The summary editor consumes Back to cancel a pending test or draft first.
                when {
                    selected == SettingsRoutes.SUMMARY && dispatcher != null -> dispatcher.onBackPressed()
                    selected != null -> back()
                    else -> onClose()
                }
            })
            val reduceMotion = LocalReduceMotion.current
            // The bar stays put and only its title changes; the page below moves in or back by depth.
            AnimatedContent(stack, transitionSpec = {
                pageTransform(initialState.depth, targetState.depth, reduceMotion)
            }, label = "settings") { shown ->
                // From the page tapped, so a second tap while it is leaving cannot stack another page on top.
                fun open(route: String) = move(shown.open(route))
                Column(
                    Modifier.fillMaxSize().background(tacitColors.paper)
                        .verticalScroll(if (shown.current == null) homeScroll else rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = if (shown.current == null) 28.dp else 12.dp),
                    verticalArrangement = Arrangement.spacedBy(if (shown.current == null) 24.dp else 16.dp),
                ) {
                    when (shown.current) {
                        SettingsRoutes.MAC -> MacConnectionPage(app)
                        SettingsRoutes.SPEECH -> SpeechSettings(app, notify, resumed, offerUndo)
                        SettingsRoutes.VOICES -> {
                            val audio = remember(app) { AudioController(app) }
                            SavedVoicesPage(audio, resumed, notify)
                        }
                        SettingsRoutes.SUMMARY -> SummarySettings(app, notify, summary, ::retrySummary)
                        SettingsRoutes.RETENTION -> AudioStorageSettings(app, notify)
                        SettingsRoutes.CLOUD_BACKUP -> PhoneCloudSettings(app, notify, mac)
                        SettingsRoutes.PHONE_ARCHIVE -> PhoneArchiveSettings(app, notify)
                        SettingsRoutes.FREE_SPACE -> FreeSpaceSettings(app, resumed, notify)
                        SettingsRoutes.BACKGROUND -> SettingsSection {
                            BackgroundChecklist(health, { open(Sources.AUDIO) }, ::requestNotifications, notify)
                        }
                        SettingsRoutes.RECENT_OPERATIONS -> RecentOperationsPage(app)
                        Sources.AUDIO -> {
                            val granted = health?.microphoneGranted
                            GroupCard {
                                if (granted == null) {
                                    ProgressLine()
                                } else {
                                    SettingsRow(
                                        strings.text(R.string.microphone_permission), status = if (granted) null else strings.text(R.string.permission_missing),
                                        problem = !granted, leading = { StatusMark(checkMark(granted)) },
                                    ) {
                                        if (!granted) TonalButton(strings.text(R.string.allow), ::requestMicrophone)
                                    }
                                    GroupDivider()
                                }
                                SettingsRow(strings.text(R.string.system_microphone_toggle), onClick = { openSystemPage(activity, SystemPage.PRIVACY, notify) })
                            }
                        }
                        else -> SettingsHome(app, recording, mac, resumed, notify, ::open)
                    }
                }
            }
        }
    }
}

internal data class RecordingSettingsStatus(
    val cloud: Boolean?, val modelsReady: Boolean?, val preparing: Boolean,
    val summaryModel: String?, val summaryProblem: String?, val backgroundProblems: Int,
    val retrySummary: (() -> Unit)? = null,
)

@Composable
private fun rememberRecordingSettings(
    app: TacitApp, health: CollectionHealth?, resumed: Int, route: String?,
    summaryRead: Result<JSONObject?>?, retrySummary: () -> Unit,
): RecordingSettingsStatus {
    val audio = remember(app) { AudioController(app) }
    val preparing by remember(audio) {
        audio.modelPreparation.map { it.preparingBase }.distinctUntilChanged()
    }.collectAsState(false)
    // Keep the last values during navigation. Saving a transcription choice does not emit vault.changes.
    val cloud by produceState<Boolean?>(null, app, resumed, route) {
        if (route == null) value = withContext(Dispatchers.IO) { app.vault.transcriptionSettings().cloud }
    }
    val ready by produceState<Boolean?>(null, resumed, route, preparing) {
        if (route == null) value = withContext(Dispatchers.IO) { runCatching { audio.modelsReady() }.getOrNull() }
    }
    val summary = summaryRead?.getOrNull()
    val model = when {
        summaryRead?.isSuccess != true -> null
        summary?.optBoolean("enabled") == true -> summary.optString("model").takeIf(String::isNotBlank)
        else -> uiStrings().text(R.string.summary_off)
    }
    val failed = summaryRead?.isFailure == true
    val problem = if (failed) uiStrings().text(R.string.summary_settings_unavailable) else visibleSummaryProblem(summary)
    return RecordingSettingsStatus(cloud, ready, preparing, model, problem,
        health?.let(::backgroundProblemCount) ?: 0, retrySummary.takeIf { failed })
}

/** These rows keep their places as models download or a problem clears. */
@Composable
internal fun RecordingSettingsRows(status: RecordingSettingsStatus, mac: MacStatus? = null, open: (String) -> Unit) {
    val strings = uiStrings()
    val transcription = when {
        status.preparing -> strings.text(R.string.models_in_progress)
        status.modelsReady == false -> strings.text(R.string.models_not_ready)
        status.cloud == true -> strings.text(R.string.transcription_cloud)
        status.cloud == false -> strings.text(R.string.transcription_on_device)
        else -> null
    }
    GroupCard {
        val macValue = when {
            mac == null -> null
            mac.removed -> strings.text(R.string.removed)
            mac.name == null -> strings.text(R.string.not_connected)
            else -> mac.name
        }
        SettingsRow(strings.text(R.string.connect_mac), icon = PhIcons.Computer, value = macValue,
            problem = mac?.removed == true, onClick = { open(SettingsRoutes.MAC) })
        GroupDivider(afterIcon = true)
        SettingsRow(strings.text(R.string.ai_summaries), icon = PhIcons.Text, status = status.summaryProblem,
            value = status.summaryModel.takeIf { status.summaryProblem == null },
            problem = status.summaryProblem != null, onClick = { open(SettingsRoutes.SUMMARY) },
            trailing = status.retrySummary?.let { retry -> { TextAction(strings.text(R.string.retry), retry) } })
    }
    SettingsSection {
        GroupLabel(strings.text(R.string.speech_transcription))
        GroupCard {
            SettingsRow(strings.text(R.string.transcription_method), icon = PhIcons.Wave, value = transcription,
                problem = status.modelsReady == false && !status.preparing, onClick = { open(SettingsRoutes.SPEECH) })
            GroupDivider(afterIcon = true)
            SettingsRow(strings.text(R.string.saved_voices), icon = PhIcons.UserSound, onClick = { open(SettingsRoutes.VOICES) })
            GroupDivider(afterIcon = true)
            val problems = status.backgroundProblems
            SettingsRow(strings.text(R.string.background_operation), icon = PhIcons.Pulse,
                value = if (problems > 0) strings.quantity(R.plurals.setup_problem_count, problems, countLabel(problems)) else null,
                problem = problems > 0, onClick = { open(SettingsRoutes.BACKGROUND) })
        }
    }
}

@Composable
private fun SettingsHome(
    app: TacitApp, recording: RecordingSettingsStatus, mac: MacStatus?, resumed: Int, notify: (String) -> Unit,
    open: (String) -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    // Rows say something only when it is a choice the user made or needs their hand; "正常" is the default.
    val audio = remember(app) { AudioController(app) }
    // On is the default and stays on across reboots; this switch is the one place to turn it off besides the notification.
    var capture by remember { mutableStateOf(audio.state()) }
    val on = app.prefs.audioCaptureWanted || capture.recording || capture.starting
    val stopWarning = capture.stopWarning?.takeUnless { capture.starting }
    LaunchedEffect(audio) {
        audio.changes.collect { capture = audio.state() }
    }
    val retention by produceState<Int?>(null, audio) {
        audio.changes.collect {
            try {
                value = withContext(Dispatchers.IO) { audio.savedRetentionDays().get() }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                value = null
            }
        }
    }
    val start = rememberRecordingStarter(app, audio, notify) { capture = audio.state() }
    SettingsSection {
        GroupCard {
            // The whole row is the switch, so it is one large target and reads as one control.
            SettingsRow(strings.text(R.string.recording), leading = { RecordingMark(on) }, checked = on,
                status = when {
                    stopWarning != null -> strings.text(stopWarning)
                    capture.starting -> strings.text(capture.message ?: R.string.recording_notification_starting)
                    else -> null
                },
                problem = stopWarning != null, onClick = {
                    if (on) {
                        audio.stop()
                        capture = audio.state()
                        app.recentOperations.record(DiagnosticButton.CAPTURE_PAUSE)
                    } else start()
                }, trailing = { RecordingSwitch(on) })
            if (capture.recording) {
                GroupDivider(afterIcon = true)
                val interview by audio.interview.collectAsState()
                InterviewRecordingRow(interview, { app.prefs.keepFutureInterviews },
                    audio::startInterview, audio::endInterview, notify, retention)
            }
            GroupDivider(afterIcon = true)
            CallTrialSettings(notify)
        }
        if (!on && stopWarning == null) GroupNote(strings.text(R.string.recording_consent))
    }
    RecordingSettingsRows(recording, mac, open)
    SettingsSection {
        GroupLabel(strings.text(R.string.settings_on_device))
        GroupCard {
            SettingsRow(strings.text(R.string.audio_retention), icon = PhIcons.ClockCounterClockwise,
                value = retention?.let(format::retentionLabel), onClick = { open(SettingsRoutes.RETENTION) })
            GroupDivider(afterIcon = true)
            SettingsRow(strings.text(R.string.free_up_space), icon = PhIcons.Broom, onClick = { open(SettingsRoutes.FREE_SPACE) })
        }
        GroupNote(strings.text(R.string.settings_audio_expires))
    }
    SettingsSection {
        GroupLabel(strings.text(R.string.settings_archive))
        GroupCard {
            SettingsRow(strings.text(R.string.phone_archive), icon = PhIcons.Archive, onClick = { open(SettingsRoutes.PHONE_ARCHIVE) })
            GroupDivider(afterIcon = true)
            SettingsRow(strings.text(R.string.cloud_backup), icon = PhIcons.CloudArrowUp, onClick = { open(SettingsRoutes.CLOUD_BACKUP) })
            GroupDivider(afterIcon = true)
            RecentOperationsRow { open(SettingsRoutes.RECENT_OPERATIONS) }
        }
    }
    GroupCard {
        AppearanceRow(app.prefs)
        GroupDivider(afterIcon = true)
        SoftwareUpdate(app, resumed)
    }
    GroupCard {
        RecentRecordingDeletion(app, audio, connected = mac?.name != null && !mac.removed, notify)
    }
}

/** Stretch just the track while the thumb is in transit. The row owns the hit target and checked state. */
@Composable
internal fun RecordingSwitch(checked: Boolean, enabled: Boolean = true) {
    val position by recordingCapsule(checked)
    // Reset Material's own thumb animation on the same frame as the track.
    key(if (feedbackEnabled) null else checked) {
        Switch(
            checked, onCheckedChange = null, enabled = enabled, thumbContent = { Box(Modifier.size(20.dp)) },
            modifier = Modifier.graphicsLayer {
                val travel = 4f * position * (1f - position)
                scaleX = 1f + .12f * travel
                scaleY = 1f - .10f * travel
            },
            colors = SwitchDefaults.colors(checkedTrackColor = tacitColors.accent, checkedThumbColor = Color.White,
                uncheckedTrackColor = tacitColors.faint.copy(alpha = .46f), uncheckedBorderColor = Color.Transparent,
                uncheckedThumbColor = Color.White),
        )
    }
}

@Composable
private fun SoftwareUpdate(app: TacitApp, resumed: Int) {
    val strings = uiStrings()
    val update by app.updates.state.collectAsState()
    val scope = rememberCoroutineScope()
    val activity = LocalActivity.current
    val latest = update.latest
    LaunchedEffect(resumed, activity) {
        if (activity != null) app.updates.resumePendingInstall(activity)
    }
    DisposableEffect(Unit) { onDispose { app.updates.clearManual() } }
    val inset = Modifier.padding(horizontal = GroupTextInset)
    if (latest != null) {
        UpdateControls(app, latest, update.install, inset, home = false)
    } else {
        SoftwareUpdateRow(inset) {
            when (update.manual) {
                Manual.CHECKING -> CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = tacitColors.muted)
                Manual.UP_TO_DATE -> Caption(strings.text(R.string.up_to_date))
                Manual.FAILED, null -> TonalButton(strings.text(R.string.check_for_updates), {
                    app.recentOperations.record(DiagnosticButton.UPDATE_CHECK)
                    scope.launch { app.updates.checkNow() }
                })
            }
        }
        if (update.manual == Manual.FAILED) {
            Caption(strings.text(R.string.update_check_failed), inset.padding(bottom = 12.dp), tacitColors.attention)
        }
    }
}
