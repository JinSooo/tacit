package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import top.jinso.tacit.BuildConfig
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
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
    var pages by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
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
        pages = ArrayList(next.pages)
        setRoute(next.current)
    }
    fun back() = move(stack.back())
    val upkeep = rememberUpkeep(app, health, resumed, selected)
    val title = if (selected == Sources.AUDIO) strings.text(R.string.microphone) else
        SettingsRoutes.title(selected, strings, mac?.takeUnless { it.removed }?.name) ?: strings.text(R.string.settings)
    BackHandler(LocalContentActive.current) { if (selected != null) back() else onClose() }
    Box(Modifier.fillMaxSize().background(tacitColors.paper).imePadding(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 680.dp).fillMaxSize()) {
            PageBar(title, onBack = { if (selected != null) back() else onClose() })
            val reduceMotion = LocalReduceMotion.current
            // The bar stays put and only its title changes; the page below moves in or back by depth.
            AnimatedContent(stack, transitionSpec = {
                pageTransform(initialState.depth, targetState.depth, reduceMotion)
            }, label = "settings") { shown ->
                // From the page tapped, so a second tap while it is leaving cannot stack another page on top.
                fun open(route: String) = move(shown.open(route))
                Column(
                    Modifier.fillMaxSize().background(tacitColors.paper)
                        .verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    when (shown.current) {
                        SettingsRoutes.MAC -> MacConnectionPage(app)
                        SettingsRoutes.SPEECH -> SpeechSettings(app, notify, resumed, offerUndo)
                        SettingsRoutes.SUMMARY -> SummarySettings(app, notify)
                        SettingsRoutes.RETENTION -> AudioStorageSettings(app, notify)
                        SettingsRoutes.PHONE_ARCHIVE -> PhoneArchiveSettings(app, notify)
                        SettingsRoutes.FREE_SPACE -> FreeSpaceSettings(app, resumed, notify)
                        SettingsRoutes.BACKGROUND -> BackgroundChecklist(health, { open(Sources.AUDIO) }, ::requestNotifications, notify)
                        SettingsRoutes.ADVANCED -> AdvancedSettings(app, upkeep, ::open)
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
                        else -> SettingsHome(app, upkeep, mac, resumed, notify, ::open)
                    }
                }
            }
        }
    }
}

/** What 语音转写, 手机对话总结 and 后台运行 have to say, on 高级 and, while one needs a hand, on the home. */
private data class Upkeep(val modelsReady: Boolean?, val summaryModel: String?, val summaryProblem: String?, val health: CollectionHealth?)

@Composable
private fun rememberUpkeep(app: TacitApp, health: CollectionHealth?, resumed: Int, route: String?): Upkeep {
    // Read again on every page change, keeping the last answer meanwhile so the home does not jump on the way back.
    val ready by produceState<Boolean?>(null, app, resumed, route) {
        value = withContext(Dispatchers.IO) { runCatching { AudioController(app).state().modelsReady }.getOrNull() }
    }
    val summary by produceState<JSONObject?>(null, app) {
        app.vault.changes.collect { value = withContext(Dispatchers.IO) { app.vault.summaryModel() } }
    }
    val model = summary?.takeIf { it.optBoolean("enabled") }?.optString("model")?.takeIf(String::isNotBlank)
    return Upkeep(ready, model, visibleSummaryProblem(summary), health)
}

@Composable
private fun UpkeepCard(routes: List<String>, upkeep: Upkeep, open: (String) -> Unit) {
    val strings = uiStrings()
    GroupCard {
        routes.forEachIndexed { index, route ->
            if (index > 0) GroupDivider()
            when (route) {
                SettingsRoutes.SPEECH -> {
                    val missing = upkeep.modelsReady == false
                    SettingsRow(strings.text(R.string.speech_transcription), value = if (missing) strings.text(R.string.models_not_ready) else null, problem = missing,
                        onClick = { open(route) })
                }
                SettingsRoutes.SUMMARY -> {
                    val problem = upkeep.summaryProblem
                    SettingsRow(strings.text(R.string.ai_summaries), status = problem, value = upkeep.summaryModel.takeIf { problem == null },
                        problem = problem != null, onClick = { open(route) })
                }
                SettingsRoutes.BACKGROUND -> {
                    val problems = upkeep.health?.let(::backgroundProblemCount) ?: 0
                    SettingsRow(strings.text(R.string.background_operation), value = if (problems > 0) strings.quantity(R.plurals.setup_problem_count, problems, countLabel(problems)) else null, problem = problems > 0,
                        onClick = { open(route) })
                }
            }
        }
    }
}

@Composable
private fun AdvancedSettings(app: TacitApp, upkeep: Upkeep, open: (String) -> Unit) {
    val strings = uiStrings()
    UpkeepCard(listOf(SettingsRoutes.SPEECH, SettingsRoutes.SUMMARY, SettingsRoutes.BACKGROUND), upkeep, open)
    AppearanceSettings(app.prefs)
    GroupCard {
        SettingsRow(strings.text(R.string.free_up_space), onClick = { open(SettingsRoutes.FREE_SPACE) })
        GroupDivider()
        SettingsRow(strings.text(R.string.phone_archive), onClick = { open(SettingsRoutes.PHONE_ARCHIVE) })
        GroupDivider()
        RecentOperationsRow { open(SettingsRoutes.RECENT_OPERATIONS) }
    }
}

@Composable
private fun SettingsHome(
    app: TacitApp, upkeep: Upkeep, mac: MacStatus?, resumed: Int, notify: (String) -> Unit,
    open: (String) -> Unit,
) {
    val format = uiFormat()
    val strings = uiStrings()
    // Rows say something only when it is a choice the user made or needs their hand; "正常" is the default.
    val audio = remember(app) { AudioController(app) }
    // On is the default and stays on across reboots; this switch is the one place to turn it off besides the notification.
    var on by remember { mutableStateOf(app.prefs.audioCaptureWanted || audio.state().recording) }
    LaunchedEffect(audio) { audio.changes.collect { on = app.prefs.audioCaptureWanted || audio.state().recording } }
    val retention by produceState<Int?>(null, audio) {
        audio.changes.collect {
            try {
                value = withContext(Dispatchers.IO) { audio.retentionSettings().get().first }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                value = null
            }
        }
    }
    val start = rememberRecordingStarter(app, audio, notify) { on = app.prefs.audioCaptureWanted || audio.state().recording }
    GroupCard {
        // The whole row is the switch, so it is one large target and reads as one control.
        SettingsRow(strings.text(R.string.recording), status = strings.text(R.string.recording_consent).takeUnless { on }, onClick = {
            if (on) {
                app.recentOperations.record(DiagnosticButton.CAPTURE_PAUSE)
                audio.stop()
                on = false
            } else start()
        }, trailing = {
            Switch(on, null, Modifier.semantics { contentDescription = if (on) strings.text(R.string.recording_enabled) else strings.text(R.string.recording_disabled) },
                colors = SwitchDefaults.colors(checkedTrackColor = tacitColors.accent, checkedThumbColor = tacitColors.paper))
        })
        GroupDivider()
        RecentRecordingDeletion(app, audio, connected = mac?.name != null && !mac.removed, notify)
        GroupDivider()
        SettingsRow(strings.text(R.string.audio_retention), value = retention?.let(format::retentionLabel),
            onClick = { open(SettingsRoutes.RETENTION) })
    }
    // What needs a hand gets its own card between the two groups, so the rows around it never change places.
    val problems = homeProblemRoutes(upkeep.modelsReady, upkeep.summaryProblem, upkeep.health)
    if (problems.isNotEmpty()) UpkeepCard(problems, upkeep, open)
    GroupCard {
        val macValue = when {
            mac == null -> null
            mac.removed -> strings.text(R.string.removed)
            mac.name == null -> strings.text(R.string.not_connected)
            else -> mac.name
        }
        // The row keeps its name; the computer's name beside it already says it is connected.
        SettingsRow(strings.text(R.string.connect_mac), value = macValue, problem = mac?.removed == true,
            onClick = { open(SettingsRoutes.MAC) })
        GroupDivider()
        SettingsRow(strings.text(R.string.advanced), onClick = { open(SettingsRoutes.ADVANCED) })
    }
    VersionLine(app, resumed)
}

/** The app version with “Check for updates”; the result stays on this line. */
@Composable
private fun VersionLine(app: TacitApp, resumed: Int) {
    val strings = uiStrings()
    val update by app.updates.state.collectAsState()
    val scope = rememberCoroutineScope()
    val activity = LocalActivity.current
    val latest = update.latest
    LaunchedEffect(resumed, activity) {
        if (activity != null) app.updates.resumePendingInstall(activity)
    }
    DisposableEffect(Unit) { onDispose { app.updates.clearManual() } }
    // 版本号和上面卡片里的行文字对齐。
    FlowRow(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = GroupTextInset), itemVerticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Caption("Tacit ${BuildConfig.VERSION_NAME}")
        when {
            latest != null -> when (val install = update.install) {
                is top.jinso.tacit.data.UpdateCheck.Install.Downloading -> {
                    val label = install.percent?.let { strings.text(R.string.downloading_update_percent, it) }
                        ?: strings.text(R.string.downloading_update)
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = tacitColors.muted)
                    Caption(label)
                }
                top.jinso.tacit.data.UpdateCheck.Install.NeedsPermission -> {
                    Caption(strings.text(R.string.allow_unknown_install))
                    TextButton(onClick = { if (activity != null) scope.launch { app.updates.startUpdate(activity) } }) {
                        Text(strings.text(R.string.install_update), style = MaterialTheme.typography.bodySmall)
                    }
                }
                top.jinso.tacit.data.UpdateCheck.Install.Failed -> {
                    Caption(strings.text(R.string.update_failed))
                    TextButton(onClick = {
                        app.recentOperations.record(DiagnosticButton.RETRY)
                        if (activity != null) scope.launch { app.updates.startUpdate(activity) }
                    }) {
                        Text(strings.text(R.string.retry), style = MaterialTheme.typography.bodySmall)
                    }
                }
                top.jinso.tacit.data.UpdateCheck.Install.Idle -> {
                    val labelRes = if (latest.canInstallInApp) R.string.update_to_version else R.string.download_version
                    TextButton(onClick = { if (activity != null) scope.launch { app.updates.startUpdate(activity) } }) {
                        Text(strings.text(labelRes, latest.version), style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            update.manual == top.jinso.tacit.data.UpdateCheck.Manual.CHECKING ->
                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = tacitColors.muted)
            update.manual == top.jinso.tacit.data.UpdateCheck.Manual.UP_TO_DATE -> Caption(strings.text(R.string.up_to_date))
            else -> {
                if (update.manual == top.jinso.tacit.data.UpdateCheck.Manual.FAILED) {
                    Text(strings.text(R.string.update_check_failed), color = tacitColors.attention)
                }
                TextButton(onClick = {
                    app.recentOperations.record(DiagnosticButton.UPDATE_CHECK)
                    scope.launch { app.updates.checkNow() }
                }) {
                    Text(strings.text(R.string.check_for_updates), style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}
