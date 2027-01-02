package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.DiagnosticCategory
import top.jinso.tacit.R
import androidx.compose.ui.platform.LocalUriHandler
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import java.util.Locale
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentScope
import androidx.compose.animation.Crossfade
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.stateDescription
import androidx.activity.compose.LocalActivity
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.withResumed
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.EditHints
import top.jinso.tacit.audio.*
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.components.*
import top.jinso.tacit.ui.onboarding.CollectionHealth
import top.jinso.tacit.ui.onboarding.SystemPage
import top.jinso.tacit.ui.onboarding.openSystemPage
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.deviceKind
import java.time.Instant
import java.time.LocalDate
import java.util.concurrent.CompletableFuture

/**
 * The phone's one page: what was said, by day. Recording is always meant to be on, like a Mac source, so it has no
 * control here; the page only speaks up when recording is off or something needs the user.
 */
@Composable internal fun AudioPage(
    app: TacitApp,
    reading: ReadingModel,
    resumed: Int,
    notify: (String) -> Unit,
    offerUndo: (String, suspend () -> Unit) -> Unit,
    onOpenSettings: (String?) -> Unit,
    onOpenSearch: (ask: Boolean) -> Unit,
    onConversation: (List<HistoryRecord>) -> Unit,
    localDays: LocalConversationDays,
    timeline: Map<LocalDate, LocalTimelineDay>,
    staleSync: Instant?,
    clock: TimelineClock,
    day: LocalDate,
    onDay: (LocalDate) -> Unit,
    onTimelineItem: (PhoneTimelineEntry.Shared, LocalDate, String?, String?) -> Unit,
    macRemoved: Boolean,
    recordingsLoadFailed: Boolean,
    retryRecordings: () -> Unit,
    organizeNow: OrganizeNowAction?,
    health: CollectionHealth?,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val activity=LocalActivity.current ?: return
    val pickMedia = rememberMediaPicker(app) { reading.media = MediaTarget(it.id) }
    val mediaError by app.media.failed.collectAsState()
    val callWarning = if (day == clock.today) callTrialWarning() else null
    val audio=remember{AudioController(app)};val scope=rememberCoroutineScope()
    var state by remember{mutableStateOf(audio.state())}
    var busy by remember { mutableStateOf(false) }
    val preparation by audio.modelPreparation.collectAsState()
    val downloadModels = { startSpeechModelDownload(audio, strings, notify) }
    val recorded = reading.recorded
    // 展开的零碎内容只留当天的，换天后收起。
    LaunchedEffect(day) { reading.openFolds = reading.openFolds.filterTo(HashSet()) { it.startsWith("$day|") } }
    val loaded = recorded != null && localDays.ready(day)
    val rows = recorded?.rows.orEmpty()
    val localRoots = recorded?.localRootIds.orEmpty()
    val mixedRoots = remember(timeline, localRoots) { mixedActivityRoots(timeline.values, localRoots) }
    val editHints = app.prefs.editHints
    val cleanup by audio.cleanupProblem.collectAsState()
    val activityActions = localActivityDialogs(app, day, cleanup, notify) { deleted ->
        reading.recorded = reading.recorded?.withoutActivityRecords(deleted)
    }
    val speakers = recorded?.speakers.orEmpty()
    fun updateSpeakers(change: (List<AudioSpeaker>) -> List<AudioSpeaker>) {
        reading.recorded = reading.recorded?.let { it.copy(speakers = change(it.speakers)) }
    }
    val update by app.updates.state.collectAsState()
    LaunchedEffect(resumed) {
        app.updates.checkIfDue()
        app.updates.resumePendingInstall(activity)
    }
    fun work(task: () -> CompletableFuture<Unit>, success: String, after: () -> Unit = {}) {
        scope.launch {
            busy = true
            try {
                withContext(Dispatchers.IO) { task().get() }
                after()
                notify(success)
            } catch (_: Exception) {
                notify(strings.text(R.string.operation_failed))
            } finally {
                busy = false
            }
        }
    }
    val owner = activity as? LifecycleOwner
    val reportRecording = rememberDiagnosticReport(app, DiagnosticCategory.RECORDING_READ)
    // A false rationale flag before the first request does not mean Android has blocked it.
    var microphoneBlocked by rememberSaveable { mutableStateOf<Boolean?>(null) }
    val microphoneGranted = activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    LaunchedEffect(microphoneGranted) {
        if (microphoneGranted) microphoneBlocked = null
    }
    val startRecording = rememberRecordingStarter(app, audio, notify, onDenied = {
        microphoneBlocked = !activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
    }) { state = audio.state() }
    LaunchedEffect(owner, resumed) {
        owner?.lifecycle?.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            audio.changes.collect { state = audio.state() }
        }
    }
    val playingSpeaker by audio.playingSpeaker.collectAsState()
    val manualTranscriptions by audio.manualTranscriptions.collectAsState()
    val toggleSample = rememberSampleToggle(audio, notify)
    var sheetMessage by remember(day, cleanup) { mutableStateOf<String?>(null) }
    val toggleConversationSample: (AudioConversationRow) -> Unit = { scene ->
        val loading = audio.playConversationSample(scene.conversationId, scene.untranscribedClipIds.toSet())
        scope.launch {
            try { withContext(Dispatchers.IO) { loading.get() } }
            catch (error: CancellationException) { throw error }
            catch (_: Exception) {
                if (audio.cleanupProblem.value == AudioCleanupProblem.RETRY) return@launch
                val msg = strings.text(R.string.preview_unavailable)
                sheetMessage = msg
                notify(msg)
            }
        }
    }
    // Each day has its own cards, so a sample playing for the old day would keep going with no stop button in sight.
    var untranscribedDay by rememberSaveable { mutableStateOf<Long?>(null) }
    var deletionDay by rememberSaveable { mutableStateOf<Long?>(null) }
    val showUntranscribed = untranscribedDay == day.toEpochDay()
    // A deletion can finish before the reader supplies its updated list. Keep the old
    // actions disabled until then, and leave recovery accessible even if the read fails.
    var awaitingDeletionRead by remember(recorded) { mutableStateOf(false) }
    val needsRetry = recorded?.conversationDeletePending == true || (awaitingDeletionRead && recordingsLoadFailed)
    val reviewDeletion: (() -> Unit)? = if (needsRetry) {
        {
            audio.stopPlayback()
            untranscribedDay = null
            sheetMessage = null
            onOpenSettings(SettingsRoutes.RETENTION)
        }
    } else null
    // Null is everything from that day; a row with the user's own words opens just its conversation.
    var untranscribedIds by rememberSaveable { mutableStateOf<List<String>?>(null) }
    LaunchedEffect(day) {
        audio.stopSamplePlayback()
        if (untranscribedDay != day.toEpochDay()) untranscribedDay = null
        sheetMessage = null
    }
    val voice = myVoiceOverview(speakers, recorded?.hasLocalVoice == true)
    val candidate = voice.candidate
    val today = clock.today
    val zone = clock.zone
    val local = localDays.byStart
    val untranscribedByDay = remember(rows, zone) {
        rows.filter { it.hasUntranscribedClips }
            .distinctBy { it.conversationId }
            .groupBy { Instant.ofEpochMilli(it.untranscribedStart ?: it.start).atZone(zone).toLocalDate() }
            .mapValues { (_, list) -> list.sortedByDescending { it.untranscribedStart ?: it.start } }
    }
    val expiring = rememberAudioExpirations(audio, untranscribedByDay, recorded?.oldestUnprocessedCapture,
        audio.retentionDays(), clock, resumed)
    val continuedDays = remember(local, timeline, zone, localRoots) {
        buildSet {
            local.forEach { (date, conversations) ->
                val next = date.plusDays(1)
                val midnight = next.atStartOfDay(zone).toInstant().toEpochMilli()
                if (conversations.any { it.end > midnight && it.records.isNotEmpty() }) add(next)
            }
            timeline.forEach { (date, shared) ->
                val next = date.plusDays(1)
                val midnight = next.atStartOfDay(zone).toInstant()
                if (shared.entries.any { entry -> entry.item.lastActivity > midnight &&
                        (entry.item.recordIds.isEmpty() || entry.item.recordIds.any { it !in localRoots }) }) add(next)
            }
        }
    }
    val availableDays = (local.keys + localDays.imports.keys + untranscribedByDay.keys + timeline.keys + continuedDays)
        .filterTo(mutableSetOf()) { it <= today }
    val earlier = availableDays.filter { it < day }.maxOrNull()
    val later = availableDays.filter { it > day }.minOrNull()
    val reduceMotion = LocalReduceMotion.current
    val pageVisible = rememberMomentPageVisible()
    var showDatePicker by rememberSaveable { mutableStateOf(false) }
    var selectedDevice by rememberSaveable { mutableStateOf<String?>(null) }
    val phone = deviceKind(app.prefs.device)
    val selectedDate = day
    val allGroups = remember(day, localDays, timeline, localRoots, phone, zone) { localDays.groupsFor(day, timeline, localRoots, null, phone, zone) }
    val devices = remember(allGroups, timeline[day], local[day], phone) {
        buildSet {
            addAll(phoneTimelineDevices(local[day].orEmpty(), timeline[day], phone))
            allGroups.flatMap { it.members }.forEach { entry ->
                when (entry) {
                    is PhoneTimelineEntry.Local, is PhoneTimelineEntry.Imported -> add(phone)
                    is PhoneTimelineEntry.Shared -> entry.segment.item.devices.mapTo(this, ::deviceKind)
                }
            }
        }.sorted()
    }
    // Keep the choice across days, but never apply a filter the reader cannot see or clear.
    val activeDevice = selectedDevice?.takeIf { devices.size > 1 && it in devices }

    var listScrolled by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize()) {
        // The date bar stays put while the day below changes.
        Box(Modifier.fillMaxWidth().padding(start = MobileLayout.gutter.dp, end = MobileLayout.trailing.dp, top = 2.dp, bottom = 2.dp)) {
            TimelineDateBar(day, today, devices, activeDevice, onDevice = { selectedDevice = it },
                onDate = { showDatePicker = true }, onSearch = { onOpenSearch(false) }, onAsk = { onOpenSearch(true) }, onSettings = { onOpenSettings(null) },
                earlier = earlier, later = later, onImport = pickMedia, onDay = onDay)
        }
        // Text scrolling up under the date bar fades into the paper instead of being cut mid-line.
        val fadeAlpha by animateFloatAsState(if (listScrolled) 1f else 0f, Motion.quick(), label = "bar-fade")
        val paper = tacitColors.paper
        Box(Modifier.weight(1f).fillMaxWidth().drawWithContent {
            drawContent()
            // About one reading line, so a line cut at the edge fades out whole instead of showing half its glyphs.
            val fade = 24.dp.toPx()
            if (fadeAlpha > 0f) drawRect(
                Brush.verticalGradient(listOf(paper, paper.copy(alpha = 0f)), startY = 0f, endY = fade),
                size = Size(size.width, fade), alpha = fadeAlpha,
            )
        }) {
        TimelineDayContent(day, activeDevice) { day, visibleDevice ->
            val dayVisible = pageVisible && transition.targetState == EnterExitState.Visible
            val listState = rememberLazyListState()
            val entering = transition.targetState == EnterExitState.Visible
            LaunchedEffect(listState, entering) {
                if (entering) snapshotFlow { listState.canScrollBackward }.collect { listScrolled = it }
            }
            val dayTimeline = timeline[day]
            val overview = dayTimeline?.overview?.takeIf { it.isNotBlank() }
            val overviewInViewport by remember(listState) {
                derivedStateOf {
                    listState.layoutInfo.visibleItemsInfo.any { it.key == "overview" || it.key == "top" }
                }
            }
            val overviewWrite = rememberOverviewWrite(
                overview, eligible = dayVisible && visibleDevice == null && timeline.isNotEmpty() && !reduceMotion,
                inViewport = overviewInViewport,
            )
            // Observe the current day even while the notice is absent. Scrolling back to a pause isn't a new pause.
            val pauseVisible by remember(listState) {
                derivedStateOf { !listState.canScrollBackward || listState.layoutInfo.visibleItemsInfo.any { it.key == "notice" } }
            }
            val paused = state.recording && (state.message == R.string.recording_speaker_playing ||
                state.message == R.string.recording_mic_busy)
            val capsule = recordingCapsule(paused, day == today && dayVisible && pauseVisible)
            val groups = if (visibleDevice == null && day == selectedDate) allGroups else
                remember(localDays, day, timeline, localRoots, visibleDevice, phone, zone) { localDays.groupsFor(day, timeline, localRoots, visibleDevice, phone, zone) }
            val entries = remember(groups) { groups.flatMap { it.members } }
            val presence = remember(entries, day, zone) { dayActivity(entries, day, zone) }
            val lines = remember(groups, reading.openFolds, day, zone) { timelineLines(groups, reading.openFolds, day, zone) }
            val anchors = remember(lines) { timelineAnchors(lines) }
            val jump = rememberSaveable(listState, saver = TimelineJump.saver) { TimelineJump() }
            val selectedRow = jump.key
            val runs = remember(lines, selectedRow) {
                // Keep the destination at a real lazy item boundary so reflowing
                // earlier NSH blocks cannot push the selected row offscreen.
                timelineReaderRuns(lines, selectedRow)
            }
            jump.Land(listState, runs, reduceMotion)
            val withOwnWords = remember(localDays, timeline, visibleDevice) { localDays.withOwnWords(timeline, visibleDevice) }
            LazyColumn(Modifier.fillMaxSize().background(tacitColors.paper), state = listState,
                contentPadding = PaddingValues(start = MobileLayout.gutter.dp, end = 8.dp, bottom = 32.dp)) {
        // The list holds on to its first row, so without this the overview would arrive out of sight above a notice.
        item(key = "top") { Spacer(Modifier.height(1.dp)) }
        if (visibleDevice != null) item(key = "device") {
            SelectedTimelineDevice(visibleDevice) { selectedDevice = null }
        }
        // Recording problems are about now, so they lead today's page and stay out of the way of past days.
        if (callWarning != null) item(key = "call-warning") {
            Box(Modifier.padding(end = 12.dp, top = 8.dp)) {
                NoticeRow(callWarning) { (activity as? top.jinso.tacit.MainActivity)?.callTrialOpen = true }
            }
        }
        val notice = if (day != today) null else recordingNotice(
            state, app.prefs.audioCaptureWanted,
            microphoneGranted,
            health?.recordingNotificationsBlocked == true, macRemoved, strings,
            backgroundLimited = health?.batteryExempt == false || health?.backgroundRestricted == true,
            preparation = preparation,
            microphoneKnown = microphoneBlocked != null || app.prefs.microphonePermissionKnown,
            microphoneBlocked = microphoneBlocked == true,
            waitingForVoice = voiceConfirmationWaiting(state.modelsReady, recorded?.hasRecordedSpeech == true, voice),
            expiring = expiring.first,
        )
        val showCleanup = day == today && (cleanup != null || reviewDeletion != null)
        val reviewOnPastDay = day != today && day.toEpochDay() == deletionDay && reviewDeletion != null
        val closing = dayEnd(loaded, recordingsLoadFailed, day in availableDays,
            availableDays.filter { it < day }.maxOrNull(), availableDays.filter { it > day }.minOrNull(),
            cleanupVisible = showCleanup || reviewOnPastDay)
        val firstDay = availableDays.isEmpty() && day == today
        val introduction = firstDay && closing.emptyLine && notice is RecordingNotice.Problem &&
            notice.start && state.message == null && callWarning == null
        if (introduction) item(key = "first-page") {
            Box(Modifier.fillParentMaxWidth().padding(end = 12.dp, bottom = 24.dp)) {
                FirstDayIntro(strings.text(R.string.timeline_empty))
            }
        }
        if (notice != null) item(key = "notice") {
            Box(Modifier.padding(end = 12.dp, top = 12.dp)) {
                when (notice) {
                    is RecordingNotice.Expiring -> ExpiringRecordingNotice(
                        notice.recording, state.modelsReady, busy, onOpenSettings,
                        onStart = startRecording.takeIf { microphoneGranted && !state.recording && !app.prefs.audioCaptureWanted },
                    ) { target ->
                        sheetMessage = null
                        untranscribedIds = null
                        untranscribedDay = target.toEpochDay()
                        if (target != day) onDay(target)
                    }
                    is RecordingNotice.Unsaved -> NoticeAction(
                        format.missingRecording(notice.gaps), null,
                        strings.text(R.string.recording_gap_dismiss), !busy,
                        { audio.dismissSaveGaps(notice.gaps) },
                    )
                    is RecordingNotice.Microphone -> NoticeAction(
                        strings.text(R.string.microphone_ungranted_recording), null,
                        strings.text(if (notice.blocked) R.string.go_to_system_settings else R.string.request_microphone_again),
                        !busy, {
                            if (notice.blocked) openSystemPage(activity, SystemPage.APP, notify) else startRecording()
                        },
                    )
                    is RecordingNotice.Problem -> {
                        val route = notice.route
                        val readFailed = state.message == R.string.recording_read_interrupted
                        when {
                            notice.start -> RecordingStartAction(notice, state, !busy, startRecording, introduction = introduction,
                                report = if (readFailed) { { ReportAction(reportRecording) } } else null,
                            )
                            route != null && readFailed -> Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.weight(1f)) { NoticeRow(notice.text) { onOpenSettings(route) } }
                                ReportAction(reportRecording)
                            }
                            route != null -> NoticeRow(notice.text) { onOpenSettings(route) }
                            notice.openNotifications -> NoticeRow(notice.text) { openSystemPage(activity, SystemPage.NOTIFICATIONS, notify) }
                            else -> NoticeText(notice.text, capsule.takeIf { paused })
                        }
                    }
                    is RecordingNotice.Models -> RecordingModelNotice(
                        notice, preparation, downloadModels, audio::cancelModelDownload,
                        onRetry = { app.recentOperations.record(DiagnosticButton.RETRY) },
                    )
                    RecordingNotice.VoiceWaiting -> Text(
                        strings.text(R.string.voice_waiting_for_speech),
                        Modifier.padding(vertical = 8.dp),
                        color = tacitColors.muted,
                    )
                }
            }
        }
        // Keep the outstanding deletion on today's page even after a restart. On a
        // past day the action stays where the untranscribed recordings were.
        if (showCleanup) item(key = "cleanup") {
            val inset = Modifier.padding(top = 8.dp, end = 12.dp)
            if (cleanup != null) {
                AudioCleanupNotice(strings.text(R.string.activity_delete_previous), activityActions.showCleanup, inset)
            } else if (reviewDeletion != null) Box(inset) {
                NoticeRow(strings.text(R.string.finish_audio_delete_title), reviewDeletion)
            }
        }
        // 有录音或删除问题时不提示新版本。
        val available = update.available
        if (day == today && notice == null && callWarning == null && !showCleanup && available != null) item(key = "update") {
            Box(Modifier.padding(end = 12.dp, top = 8.dp)) {
                Surface(color = tacitColors.fill, shape = MaterialTheme.shapes.medium) {
                    UpdateControls(app, available, update.install, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), home = true)
                }
            }
        }
        if (day == today && organizeNow != null) {
            item(key = "organize-now") {
                OrganizeNowLine(organizeNow, filtered = visibleDevice != null, Modifier.padding(end = 12.dp))
            }
        } else if (visibleDevice == null && overview != null) {
            item(key = "overview") {
                OverviewText(overview, overviewWrite?.takeIf { overviewInViewport && !it.finished },
                    Modifier.padding(top = 8.dp, end = 12.dp, bottom = 12.dp))
            }
        }
        if (candidate != null) item(key = "voice-${candidate.id}") {
                    Column(Modifier.padding(top = 12.dp, end = 12.dp)) {
                VoiceConfirmation(
                            candidate, !busy, playingSpeaker == candidate.id,
                            play = { toggleSample(candidate.id) },
                    mark = {
                        audio.stopPlayback()
                        work({ audio.markMe(candidate.id) }, strings.text(R.string.voice_marked_me)) {
                            updateSpeakers { all -> all.map { if (it.id == candidate.id) it.copy(isMe = true) else it } }
                        }
                    },
                    ignore = {
                        audio.stopPlayback()
                        scope.launch {
                            busy = true
                            try {
                                withContext(Dispatchers.IO) { audio.setIgnored(candidate.id, true).get() }
                                updateSpeakers { all -> all.filterNot { it.id == candidate.id } }
                                offerUndo(strings.text(R.string.voice_try_another)) {
                                    withContext(Dispatchers.IO) { audio.setIgnored(candidate.id, false).get() }
                                }
                            } catch (error: CancellationException) {
                                throw error
                            } catch (_: Exception) {
                                notify(strings.text(R.string.operation_failed))
                            } finally {
                                busy = false
                            }
                        }
                    },
                )
            }
        }
        if ((!loaded && !recordingsLoadFailed) || busy) item(key = "progress") { ProgressLine(Modifier.padding(end = 12.dp, top = 8.dp)) }
        if (mediaError) item(key = "media-error") {
            ReadRetryRow(strings.text(R.string.media_unavailable), {
                scope.launch(Dispatchers.IO) { app.media.load() }
            }, Modifier.padding(top = 8.dp, end = 12.dp))
        }
        if (recordingsLoadFailed && !(showCleanup && cleanup != null)) item(key = "failed") {
            ReadRetryRow(
                strings.text(R.string.recordings_unavailable), {
                    app.recentOperations.record(DiagnosticButton.RETRY)
                    retryRecordings()
                },
                Modifier.padding(top = 8.dp, end = 12.dp),
            )
        } else if (closing.emptyLine && !introduction) item(key = "empty") {
            Box(Modifier.fillParentMaxWidth().padding(end = 12.dp),
                contentAlignment = Alignment.Center) {
                Spacer(Modifier.fillParentMaxHeight(0.6f))
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    val empty = if (firstDay)
                        firstRecordingHint(state, voice, notice) else R.string.day_without_records
                    Text(strings.text(empty), style = dayOverviewStyle, color = tacitColors.muted,
                        textAlign = TextAlign.Center)
                    closing.underEmptyLine?.let { target ->
                        Spacer(Modifier.height(12.dp))
                        TextAction(readDayLabel(target, today, later = target > day), { onDay(target) }, color = tacitColors.accent)
                    }
                }
            }
        }
        val hasEditableActivity = cleanup == null && entries.any { it.editableActivity(localRoots, mixedRoots) != null }
        // This is the last optional header. Resolve its live index on a jump:
        // syncing, permission notices and device filters all change the prefix.
        if (presence.all.isNotEmpty() || anchors.size > 1) item(key = TIMELINE_RULER) {
            DayActivityStrip(presence, day, zone, Modifier.padding(top = 12.dp, end = 12.dp),
                anchors, onJump = jump::select)
        }
        // 编辑提示放在第一段普通内容下面，不放在折叠行或专注块下。
        val hintKey = lines.firstOrNull { line ->
            line is TimelineLine.Row && !line.focus && line.entry !is PhoneTimelineEntry.Imported &&
                (line.entry as? PhoneTimelineEntry.Local)?.row?.records?.isEmpty() != true
        }?.key
        // One lazy interval for the day. A separate item closure for every
        // group keeps thousands of captures alive even when offscreen.
        items(count = runs.size, key = { runs[it].first().key }) { position ->
            val run = runs[position]
            val usingReader = run.first().readerEligible()
            val showHint = editHints.shouldShow(EditHints.Kind.TIMELINE, hasEditableActivity)
            val firstKey = run.first().key
            val rowInViewport by remember(listState, firstKey) {
                derivedStateOf { listState.layoutInfo.visibleItemsInfo.any { it.key == firstKey } }
            }
            val models = if (usingReader) run.map { line ->
                val scene = ((line as TimelineLine.Row).entry as PhoneTimelineEntry.Local).row
                recordingPreview(scene, recorded?.summaries?.get(scene.key), recorded?.activityDescriptions?.get(scene.key),
                    dayTimeline != null, if (showHint && line.key == hintKey) strings.text(R.string.timeline_edit_hint) else null)
            } else emptyList()
            val render: @Composable (Int, Dp?) -> Unit = { index, height ->
                val line = run[index]
                val entry = (line as? TimelineLine.Row)?.entry
                val summary = (entry as? PhoneTimelineEntry.Local)?.row?.key?.let { recorded?.summaries?.get(it) }
                val visible = dayVisible && rowInViewport
                val member = (line as? TimelineLine.Row)?.member == true
                // Keep disclosures and editing hints in the same reading column
                // as the text they describe, outside the draft cross-fade.
                val note: @Composable () -> Unit = {
                    if (entry is PhoneTimelineEntry.Shared) {
                        entry.localRows.mapNotNull { it.callWarning }.distinct().forEach { warning ->
                            Caption(strings.text(warning.message), color = tacitColors.attention)
                        }
                    }
                    if (line.key == hintKey && editHints.shouldShow(EditHints.Kind.TIMELINE, hasEditableActivity)) {
                        EditHintLabel(editHints, EditHints.Kind.TIMELINE, dayVisible)
                    }
                }
                val toggle = {
                    reading.openFolds = if (line.key in reading.openFolds) reading.openFolds - line.key else reading.openFolds + line.key
                }
                when {
                    line is TimelineLine.Fold -> TimelineFoldedRow(line, Modifier, toggle)
                    line is TimelineLine.Activity -> TimelineActivityRow(line, recorded, visible, toggle)
                    entry is PhoneTimelineEntry.Imported -> MediaTimelineRow(entry.files, visible) {
                        reading.media = MediaTarget(entry.files.first().id)
                    }
                    entry is PhoneTimelineEntry.Local -> RecordedConversation(
                        entry.row, summary, { records ->
                            if (records.isNotEmpty()) onConversation(records) else {
                                sheetMessage = null
                                untranscribedIds = listOf(entry.row.conversationId)
                                untranscribedDay = day.toEpochDay()
                            }
                        }, Modifier,
                        showsSource = dayTimeline != null, visible = visible,
                        description = recorded?.activityDescriptions?.get(entry.row.key),
                        target = entry.editableActivity(localRoots, mixedRoots),
                        actions = activityActions, member = member, note = note,
                        preview = models.getOrNull(index), rowHeight = height,
                        onHint = if (showHint && line.key == hintKey && dayVisible) {
                            { editHints.recordAppearance(EditHints.Kind.TIMELINE, true) }
                        } else null,
                    )
                    entry is PhoneTimelineEntry.Shared -> ProjectedTimelineRow(
                        entry.segment.item, Modifier, visible, dim = (line as TimelineLine.Row).dim,
                        member = member, segment = entry.segment, usesGroupHeading = line.groupHeadingKey != null, note = note,
                    ) { onTimelineItem(entry, entry.start.atZone(zone).toLocalDate(), visibleDevice, line.groupHeadingKey) }
                }
            }
            // The native fallback already reserves the trailing gutter.
            Box(Modifier.markTimelineDestination(jump, firstKey)) {
                if (usingReader) ReaderBlock(models, endPadding = 12.dp, item = render)
                else render(0, null)
            }
        }
        val untranscribed = untranscribedByDay[day].orEmpty().filterNot { it.conversationId in withOwnWords }
        if (reviewOnPastDay) item(key = "deletion-$day") {
            Box(Modifier.padding(top = 8.dp, end = 12.dp)) {
                NoticeRow(strings.text(R.string.finish_audio_delete_title), reviewDeletion)
            }
        }
        if (untranscribed.isNotEmpty()) item(key = "untranscribed-$day") {
            UntranscribedAction(untranscribed.size, entries.isNotEmpty(), Modifier) {
                sheetMessage = null
                untranscribedIds = untranscribed.map { it.conversationId }
                untranscribedDay = day.toEpochDay()
            }
        }
        staleSync?.takeIf { day == today }?.let { instant ->
            val synced = if (instant.atZone(zone).toLocalDate() == day) format.clock(instant.toEpochMilli())
                else format.dateAndClock(instant.toEpochMilli())
            item(key = "timeline-sync-time") {
                Caption(strings.text(R.string.timeline_synced, synced), Modifier.padding(top = 12.dp, end = 12.dp))
            }
        }
        // Reading to the end of a day goes on to the one before, where the thumb already is.
        closing.earlierAtEnd?.let { before ->
            item(key = "read-earlier") {
                Box(Modifier.padding(top = 8.dp).offset(x = (-12).dp)) {
                    TextAction(readDayLabel(before, today), { onDay(before) },
                        color = tacitColors.accent)
                }
            }
        }
    }
        }
        }
    }
    val untranscribedForDay = remember(day, untranscribedByDay, untranscribedIds, expiring.deadlines) {
        // A conversation can begin before midnight and hold the user's own words only after it.
        val shown = untranscribedIds?.toHashSet()?.let { ids ->
            untranscribedByDay.values.asSequence().flatten().filter { it.conversationId in ids }.toList()
        } ?: untranscribedByDay[day].orEmpty()
        shown.sortedBy { expiring.deadlines[it.conversationId] ?: Long.MAX_VALUE }
    }
    LaunchedEffect(untranscribedForDay, playingSpeaker, showUntranscribed) {
        if (!showUntranscribed) return@LaunchedEffect
        val activeKeys = untranscribedForDay.mapTo(HashSet()) { conversationPlaybackKey(it.conversationId) }
        val activePlaying = playingSpeaker
        if (activePlaying != null && activePlaying.startsWith("conversation:") && activePlaying !in activeKeys) {
            audio.stopPlayback()
        }
        if (untranscribedForDay.isEmpty()) {
            audio.stopPlayback()
            untranscribedDay = null
            sheetMessage = null
        }
    }
    if (showUntranscribed && untranscribedForDay.isNotEmpty()) {
        UntranscribedAudioSheet(
            scenes = untranscribedForDay,
            expiring = expiring.deadlines,
            voice = voice,
            modelsReady = state.modelsReady,
            busy = busy || awaitingDeletionRead,
            playingKey = playingSpeaker,
            statuses = manualTranscriptions,
            statusMessage = sheetMessage,
            recordingEnabled = app.prefs.enabled(AUDIO_SOURCE),
            cleanup = cleanup,
            reviewDeletion = reviewDeletion,
            onShowCleanup = activityActions.showCleanup,
            onTogglePlay = { id ->
                if (audio.playingSpeaker.value == conversationPlaybackKey(id)) {
                    audio.stopSamplePlayback()
                } else if (audio.cleanupProblem.value != AudioCleanupProblem.RETRY) {
                    untranscribedForDay.firstOrNull { it.conversationId == id }?.let(toggleConversationSample)
                }
            },
            onTranscribe = { scene ->
                if (audio.cleanupProblem.value == AudioCleanupProblem.RETRY) return@UntranscribedAudioSheet
                audio.stopPlayback()
                scope.launch {
                    busy = true
                    try {
                        val targetClips = scene.untranscribedClipIds.toSet()
                        withContext(Dispatchers.IO) {
                            audio.transcribeConversation(scene.conversationId, targetClips).get()
                        }
                        sheetMessage = null
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        val message = (error.cause as? AudioRetryRejected)?.messageId ?: R.string.operation_failed
                        sheetMessage = strings.text(message)
                    } finally {
                        busy = false
                    }
                }
            },
            onRetry = { scene ->
                if (audio.cleanupProblem.value == AudioCleanupProblem.RETRY) return@UntranscribedAudioSheet
                app.recentOperations.record(DiagnosticButton.RETRY)
                audio.stopPlayback()
                scope.launch {
                    busy = true
                    try {
                        withContext(Dispatchers.IO) {
                            audio.retryConversationTranscription(scene.conversationId).get()
                        }
                        // A queued job may already have finished by the time the UI resumes.
                        // Let the row show its current state instead of pinning an old message.
                        sheetMessage = null
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        // The sheet already shows why a retry was refused.
                        if (error.cause !is AudioRetryRejected) sheetMessage = strings.text(R.string.operation_failed)
                    } finally {
                        busy = false
                    }
                }
            },
            onDelete = { scene ->
                if (busy || awaitingDeletionRead || audio.cleanupProblem.value != null ||
                    reading.recorded?.conversationDeletePending == true)
                    return@UntranscribedAudioSheet
                deletionDay = day.toEpochDay()
                audio.stopPlayback()
                scope.launch {
                    busy = true
                    try {
                        val result = withContext(Dispatchers.IO) {
                            audio.deleteConversationAudio(scene.conversationId, scene.untranscribedClipIds.toSet()).get()
                        }
                        val msg = when (result) {
                            DeleteConversationAudioResult.DELETED -> strings.text(R.string.deleted)
                            DeleteConversationAudioResult.CHANGED -> strings.text(R.string.untranscribed_changed)
                            DeleteConversationAudioResult.CLEANUP_PENDING -> strings.text(R.string.finish_audio_delete_notice)
                            DeleteConversationAudioResult.PREVIOUS_PENDING -> strings.text(R.string.previous_audio_delete_notice)
                            DeleteConversationAudioResult.ALREADY_TRANSCRIBED -> strings.text(R.string.untranscribed_already_transcribed)
                            DeleteConversationAudioResult.NOT_FOUND -> strings.text(R.string.untranscribed_already_removed)
                        }
                        awaitingDeletionRead = result == DeleteConversationAudioResult.CLEANUP_PENDING ||
                            result == DeleteConversationAudioResult.PREVIOUS_PENDING
                        sheetMessage = msg.takeUnless { result == DeleteConversationAudioResult.CLEANUP_PENDING }
                        notify(msg)
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        val message = strings.text(R.string.delete_retry)
                        sheetMessage = message
                        notify(message)
                    } finally {
                        busy = false
                    }
                }
            },
            onDismiss = {
                audio.stopPlayback()
                untranscribedDay = null
                sheetMessage = null
            },
        )
    }
    if (showDatePicker) {
        val week = if (activeDevice == null) weekDates(day, today).mapNotNull { date ->
            val cached = timeline[date]
            val titles = cached?.entries.orEmpty().map { it.item }
                .filterNot { it.draft || it.quiet || it.focus }.map { it.title }
            val phone = local[date].orEmpty().filterNot { it.private }.mapNotNull { recorded?.summaries?.get(it.key)?.title }
            weekLine(cached?.overview, titles + phone).takeIf(String::isNotEmpty)?.let { date to it }
        } else emptyList()
        TimelineDatePickerSheet(
            selected = day,
            today = today,
            availableDays = availableDays,
            week = week,
            onSelect = { chosen ->
                onDay(chosen)
                showDatePicker = false
            },
            onDismiss = { showDatePicker = false },
        )
    }
}

@Composable
internal fun TimelineDayContent(
    day: LocalDate, device: String?,
    content: @Composable AnimatedContentScope.(LocalDate, String?) -> Unit,
) {
    // Keep the outgoing day's filter during the fade. Only the date moves, never the whole list.
    AnimatedContent(day to device, contentKey = { it.first }, transitionSpec = {
        dayFade()
    }, label = "day") { (date, filter) -> content(date, filter) }
}

@Composable
internal fun TimelineDateBar(
    day: LocalDate, today: LocalDate, devices: List<String>, selected: String?,
    onDevice: (String?) -> Unit, onDate: () -> Unit, onSearch: () -> Unit, onSettings: () -> Unit,
    earlier: LocalDate?, later: LocalDate?, onImport: (() -> Unit)? = null, onAsk: (() -> Unit)? = null,
    onDay: (LocalDate) -> Unit,
) {
    val strings = uiStrings()
    val tools: @Composable () -> Unit = {
        if (onImport != null) IconButton(onClick = onImport) {
            Icon(PhIcons.Add, strings.text(R.string.media_import), Modifier.size(20.dp), tint = tacitColors.ink)
        }
        if (onAsk != null) IconButton(onClick = onAsk) {
            Icon(PhIcons.Ask, strings.text(R.string.ask_records), Modifier.size(21.dp), tint = tacitColors.ink)
        }
        if (devices.size > 1) DeviceFilter(devices, selected, onDevice)
        IconButton(onClick = onSearch) {
            Icon(PhIcons.Search, strings.text(R.string.search), Modifier.size(22.dp), tint = tacitColors.ink)
        }
        IconButton(onClick = onSettings) {
            Icon(PhIcons.Settings, strings.text(R.string.settings), Modifier.size(23.dp), tint = tacitColors.ink)
        }
    }
    val measure = rememberTextMeasurer()
    val zh = uiFormat().lang == AppLang.ZH
    val locale = if (zh) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val monthDay = remember(strings) { DateTimeFormatter.ofPattern(strings.text(R.string.day_heading), locale) }
    val withYear = remember(strings) { DateTimeFormatter.ofPattern(strings.text(R.string.day_heading_year), locale) }
    // Tabular digits. Measure each month once so that changing the day never moves the arrows under a finger.
    val (monthWidth, yearWidth) = remember(measure, monthDay, withYear) {
        val months = if (zh) 12..12 else 1..12
        fun widest(pattern: DateTimeFormatter) = months.maxOf { month ->
            val text = dayLabel(today.withDayOfMonth(28).withMonth(month).format(pattern), zh)
            measure.measure(text, dayTitleStyle, softWrap = false).size.width
        }
        widest(monthDay) to widest(withYear)
    }
    val otherYear = day.year != today.year
    val full = day.format(if (otherYear) withYear else monthDay)
    val animate = feedbackEnabled
    val todayLabel = strings.text(R.string.today)
    val todayPadding = 4.dp
    val todayWidth = measure.measure(todayLabel, clockStyle, softWrap = false).size.width
    val note: @Composable () -> Unit = {
        AnimatedContent(day, transitionSpec = { dayFade() }, label = "day-note") { TimelineDayNote(it, today) }
    }
    val navigation: @Composable () -> Unit = {
        // “Today” always comes before the arrows, away from repeated previous-day taps.
        if (day != today) {
            Box(Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
                .clip(MaterialTheme.shapes.small).clickable(role = Role.Button) { onDay(today) }
                .padding(horizontal = todayPadding), contentAlignment = Alignment.Center) {
                Text(todayLabel, style = clockStyle, color = tacitColors.ink)
            }
        }
        if (earlier != null || later != null) {
            val previousTint by animateColorAsState(if (earlier == null) tacitColors.faint else tacitColors.ink,
                Motion.quick(), label = "earlier")
            val nextTint by animateColorAsState(if (later == null) tacitColors.faint else tacitColors.ink,
                Motion.quick(), label = "later")
            IconButton(onClick = { earlier?.let(onDay) }, enabled = earlier != null) {
                Icon(PhIcons.Previous, strings.text(R.string.previous_day), tint = previousTint)
            }
            IconButton(onClick = { later?.let(onDay) }, enabled = later != null) {
                Icon(PhIcons.Next, strings.text(R.string.next_day), tint = nextTint)
            }
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        // Both right-hand rows share a grid. Reserve the widest month, filter and Today
        // even if absent, so moving across days or years never shifts an arrow under a finger.
        // Compose rounds each target and each padding edge separately. At 420 dpi,
        // two 4 dp edges occupy 22 px, one more than a single 8 dp reservation.
        val hasNavigation = day != today || earlier != null || later != null
        val controlsPx = with(LocalDensity.current) {
            val target = MobileLayout.control.dp.roundToPx()
            val top = (2 + listOfNotNull(onImport, onAsk).size + if (hasNavigation || devices.size > 1) 1 else 0) * target
            val second = 2 * target + maxOf(target, todayWidth + 2 * todayPadding.roundToPx())
            if (hasNavigation) maxOf(top, second) else top
        }
        val width = with(LocalDensity.current) { constraints.maxWidth - 16.dp.roundToPx() - 4.dp.roundToPx() }
        val besideTools = width - controlsPx
        val stacked = monthWidth > besideTools
        val compact = yearWidth > (if (stacked) width else besideTools)
        // Even a full-width title can wrap at accessibility sizes. Choose a
        // single hierarchy for every month so that a longer date never moves the arrows.
        val narrow = monthWidth > width
        val dateStyle = if (narrow) dayTitleStyle.copy(fontSize = 18.sp, lineHeight = 26.sp) else dayTitleStyle
        val inlineNote = !hasNavigation
        val separateYear = compact && hasNavigation
        // Accessibility scaling is nonlinear. Summing nominal sp line
        // heights misses font metrics and pixel rounding in the two Text nodes.
        val measuredHeight = remember(measure, dateStyle, monthDay, withYear, compact, separateYear, narrow) {
            fun height(pattern: DateTimeFormatter) = measure.measure(
                dayLabel(today.withMonth(12).withDayOfMonth(28).format(pattern), zh, narrow),
                dateStyle, softWrap = false).size.height
            val dateHeight = if (compact) height(monthDay) else maxOf(height(monthDay), height(withYear))
            val yearHeight = if (separateYear)
                measure.measure(today.year.toString(), clockStyle, softWrap = false).size.height else 0
            dateHeight + yearHeight
        }
        val minHeight = with(LocalDensity.current) {
            if (inlineNote) maxOf(58.dp, measuredHeight.toDp()) else measuredHeight.toDp()
        }
        val title: @Composable (Modifier) -> Unit = { slot ->
            Column(slot.heightIn(min = maxOf(48.dp, minHeight)).clip(MaterialTheme.shapes.small)
                .clickable(role = Role.Button, onClickLabel = strings.text(R.string.select_date), onClick = onDate)
                .semantics { heading(); contentDescription = if (zh) full.replace(" ", "") else full },
                verticalArrangement = Arrangement.Center) {
                if (separateYear && otherYear) Text(day.year.toString(), Modifier.clearAndSetSemantics {},
                    style = clockStyle, color = tacitColors.muted)
                Row(Modifier.clearAndSetSemantics {}, verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    AnimatedContent(day, Modifier.weight(1f, fill = false).clipToBounds(), contentAlignment = Alignment.CenterStart,
                        transitionSpec = { dateRoll(targetState > initialState, animate) }, label = "day-title") { date ->
                        val pattern = if (!compact && date.year != today.year) withYear else monthDay
                        Text(dayLabel(date.format(pattern), zh, narrow), style = dateStyle, color = tacitColors.ink)
                    }
                    Icon(PhIcons.Down, null, Modifier.size(13.dp), tint = tacitColors.muted)
                }
                if (inlineNote) {
                    Spacer(Modifier.height(3.dp))
                    note()
                }
            }
        }
        if (stacked) Column {
            title(Modifier.fillMaxWidth())
            // Five 48 dp controls can leave less than one digit for the
            // year or weekday. Keep both with the full-width date above.
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { tools() }
            if (hasNavigation) Row(Modifier.fillMaxWidth().heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f).padding(end = 8.dp)) { note() }
                navigation()
            }
        } else Column {
            val toolsWidth = with(LocalDensity.current) { controlsPx.toDp() }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                title(Modifier.weight(1f))
                Row(Modifier.width(toolsWidth), horizontalArrangement = Arrangement.End) { tools() }
            }
            if (hasNavigation) Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { note() }
                Row(Modifier.width(toolsWidth), horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically) { navigation() }
            }
        }
    }
}

@Composable
internal fun SelectedTimelineDevice(device: String, modifier: Modifier = Modifier, onClear: () -> Unit) {
    TextButton(onClear, modifier.offset(x = (-12).dp)) {
        Text(uiFormat().deviceName(device))
        Icon(PhIcons.Close, uiStrings().text(R.string.all_devices), Modifier.padding(start = 8.dp).size(16.dp))
    }
}

@Composable
private fun DeviceFilter(devices: List<String>, selected: String?, onChange: (String?) -> Unit) {
    val format = uiFormat()
    val strings = uiStrings()
    val all = strings.text(R.string.all_devices)
    var expanded by remember(devices) { mutableStateOf(false) }
    Box {
        IconButton({ expanded = true }, Modifier.size(48.dp).semantics { stateDescription = selected?.let(format::deviceName) ?: all }) {
            Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) {
                Icon(PhIcons.Devices, strings.text(R.string.device_filter),
                    tint = if (selected != null) tacitColors.accent else tacitColors.muted)
                if (selected != null) Box(Modifier.align(Alignment.TopEnd).size(6.dp).background(tacitColors.accent, CircleShape))
            }
        }
        TacitMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            (listOf(null) + devices).forEach { device ->
                DropdownMenuItem(
                    text = { Text(device?.let(format::deviceName) ?: all) },
                    trailingIcon = { if (selected == device) Icon(PhIcons.Check, null, tint = tacitColors.accent) },
                    onClick = { expanded = false; onChange(device) },
                )
            }
        }
    }
}

/** One tap does both system prompts and the start, because capture may only begin from a visible page. */
@Composable
internal fun rememberRecordingStarter(
    app: TacitApp, audio: AudioController, notify: (String) -> Unit,
    onDenied: (() -> Unit)? = null, after: () -> Unit,
): () -> Unit {
    val strings = uiStrings()
    val activity = LocalActivity.current ?: return {}
    val owner = activity as? LifecycleOwner
    val scope = rememberCoroutineScope()
    fun start() {
        try {
            app.prefs.setEnabled(AUDIO_SOURCE, true)
            audio.start(activity)
        } catch (_: Exception) {
            notify(strings.text(R.string.recording_start_failed))
        }
        after()
    }
    val recoverPermission = rememberPermissionRecovery(notify)
    fun denied() {
        if (onDenied != null) onDenied()
        else recoverPermission(Manifest.permission.RECORD_AUDIO, strings.text(R.string.microphone_ungranted_recording))
    }
    fun startWhenVisible() {
        // Permission callbacks can arrive before onResume. Recheck the microphone after the
        // optional notification prompt, which can be declined without cancelling capture.
        scope.launch {
            fun resumeCapture() {
                if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) start()
                else denied()
            }
            owner?.lifecycle?.withResumed { resumeCapture() } ?: resumeCapture()
        }
    }
    val notifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        startWhenVisible()
    }
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        app.captureState.microphoneChanged(activity, decisionReturned = true)
        when {
            !granted -> denied()
            Build.VERSION.SDK_INT >= 33 &&
                activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED ->
                notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            else -> startWhenVisible()
        }
    }
    return {
        app.recentOperations.record(DiagnosticButton.CAPTURE_RESUME)
        microphone.launch(Manifest.permission.RECORD_AUDIO)
    }
}

@Composable
internal fun AudioCleanupNotice(message: String, onDetails: () -> Unit, modifier: Modifier = Modifier) {
    val action = uiStrings().text(R.string.activity_delete_details)
    val style = MaterialTheme.typography.bodyMedium.copy(lineBreak = LineBreak.Heading)
    val measure = rememberTextMeasurer()
    val labelWidth = measure.measure(action, MaterialTheme.typography.labelLarge, softWrap = false).size.width
    val details: @Composable () -> Unit = { TextAction(action, onDetails, color = tacitColors.accent) }
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val room = with(LocalDensity.current) {
            (maxWidth - 8.dp - maxOf(ButtonDefaults.MinWidth, labelWidth.toDp() + 24.dp)).roundToPx()
        }
        val announce = Modifier.semantics { liveRegion = LiveRegionMode.Polite }
        if (room <= 0 || measure.measure(message, style, maxLines = 2,
                constraints = Constraints(maxWidth = room)).hasVisualOverflow) {
            Column(Modifier.fillMaxWidth()) {
                Text(message, announce.fillMaxWidth(), style = style, color = tacitColors.attention)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) { details() }
            }
        } else {
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                Text(message, announce.weight(1f), style = style, color = tacitColors.attention)
                details()
            }
        }
    }
}

/** Only the empty day gets the cover art. Never present an illustration as measured audio. */
@Composable
internal fun FirstDayIntro(title: String) {
    val colors = tacitColors
    val window = LocalWindowInfo.current
    val compact = with(LocalDensity.current) { window.containerSize.height.toDp() < 500.dp || fontScale > 1.6f }
    Column(
        modifier = Modifier.fillMaxWidth().padding(top = if (compact) 0.dp else 32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (!compact) {
            val art = if (colors.paper.luminance() < .5f) R.drawable.first_night else R.drawable.first_day
            Image(painterResource(art), contentDescription = null,
                modifier = Modifier.widthIn(max = 278.dp).fillMaxWidth().aspectRatio(3f))
        }
        Text(title, style = dayOverviewStyle.copy(fontFamily = FontFamily.Default, fontWeight = FontWeight.SemiBold),
            textAlign = TextAlign.Center, color = colors.ink)
    }
}

internal sealed interface RecordingNotice {
    data class Problem(
        val text: String,
        val route: String? = null,
        val start: Boolean = false,
        val openNotifications: Boolean = false,
    ) : RecordingNotice

    data class Microphone(val blocked: Boolean) : RecordingNotice
    data class Unsaved(val gaps: List<AudioSaveGap>) : RecordingNotice
    data class Expiring(val recording: ExpiringRecording) : RecordingNotice
    enum class Models : RecordingNotice { DOWNLOAD, PREPARING, RETRY }
    data object VoiceWaiting : RecordingNotice
}

internal fun firstRecordingHint(state: AudioState, voice: MyVoiceOverview, notice: RecordingNotice?) = when {
    // Optional notifications and battery settings do not stop a recording already in progress.
    notice != null && !(notice is RecordingNotice.Problem &&
        (notice.openNotifications || notice.route == SettingsRoutes.BACKGROUND)) -> R.string.timeline_empty
    !state.recording || !state.modelsReady || state.message != null || voice.candidate != null -> R.string.timeline_empty
    voice.confirmed.isNotEmpty() || voice.hasVoiceprint -> R.string.first_recording_known
    else -> R.string.first_recording_unknown
}

internal fun voiceConfirmationWaiting(modelsReady: Boolean, hasRecordedSpeech: Boolean, voice: MyVoiceOverview): Boolean =
    modelsReady && hasRecordedSpeech && voice.confirmed.isEmpty() && !voice.hasVoiceprint && voice.candidate == null

internal fun recordingNotice(
    state: AudioState,
    wanted: Boolean,
    microphoneGranted: Boolean,
    notificationsBlocked: Boolean,
    macRemoved: Boolean,
    strings: UiStrings,
    backgroundLimited: Boolean = false,
    preparation: SpeechPreparationState = SpeechPreparationState(),
    waitingForVoice: Boolean = false,
    microphoneKnown: Boolean = false,
    microphoneBlocked: Boolean = false,
    expiring: ExpiringRecording? = null,
): RecordingNotice? = when {
    !state.recording && !state.starting && state.stopWarning != null -> RecordingNotice.Problem(
        strings.text(state.stopWarning), route = Sources.AUDIO.takeUnless { microphoneGranted }, start = microphoneGranted,
    )
    !microphoneGranted && (wanted || state.recording || state.starting) ->
        RecordingNotice.Problem(strings.text(R.string.microphone_ungranted), Sources.AUDIO)
    state.message == R.string.recording_storage_paused ->
        RecordingNotice.Problem(strings.text(R.string.recording_storage_paused))
    state.starting -> RecordingNotice.Problem(strings.text(state.message ?: R.string.recording_notification_starting))
    state.saveGaps.isNotEmpty() && (state.recording || state.message == null) ->
        RecordingNotice.Unsaved(state.saveGaps)
    !microphoneGranted && microphoneKnown -> RecordingNotice.Microphone(microphoneBlocked)
    expiring != null && state.message == null && (microphoneGranted || wanted) -> RecordingNotice.Expiring(expiring)
    !state.recording && !wanted && state.message == null ->
        RecordingNotice.Problem(strings.text(R.string.recording_off), start = true)
    !state.recording && state.message != null ->
        RecordingNotice.Problem(strings.text(state.message), start = true)
    !state.modelsReady -> when {
        preparation.preparingBase -> RecordingNotice.Models.PREPARING
        preparation.target == SpeechModelTarget.Base && preparation.phase == SpeechPreparationPhase.ERROR -> RecordingNotice.Models.RETRY
        else -> RecordingNotice.Models.DOWNLOAD
    }
    state.message != null -> RecordingNotice.Problem(strings.text(state.message))
    notificationsBlocked -> RecordingNotice.Problem(strings.text(R.string.recording_notifications_off), openNotifications = true)
    macRemoved -> RecordingNotice.Problem(strings.text(R.string.mac_removed_notice), SettingsRoutes.MAC)
    backgroundLimited && (state.recording || wanted) ->
        RecordingNotice.Problem(strings.text(R.string.recording_background_limited), SettingsRoutes.BACKGROUND)
    waitingForVoice -> RecordingNotice.VoiceWaiting
    else -> null
}

@Composable
internal fun RecordingModelNotice(
    notice: RecordingNotice.Models, preparation: SpeechPreparationState,
    download: () -> Unit, cancel: () -> Unit, onRetry: () -> Unit,
) {
    val strings = uiStrings()
    Box(Modifier.preparationEdge(notice == RecordingNotice.Models.PREPARING && !preparation.cancelling)) {
        val padding = Modifier.padding(vertical = 8.dp)
        if (notice == RecordingNotice.Models.DOWNLOAD) {
            Column(padding.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(strings.text(R.string.recording_models_missing), color = tacitColors.ink)
                PrimaryButton(strings.text(R.string.models_download_with_size, strings.speechModelSize()), download, enabled = !preparation.busy)
            }
        } else {
            SpeechPreparationStatus(preparation, cancel, padding, retry = if (notice == RecordingNotice.Models.RETRY) {
                { onRetry(); download() }
            } else null)
        }
    }
}

@Composable
internal fun RecordingStartAction(
    notice: RecordingNotice.Problem, state: AudioState, enabled: Boolean, onClick: () -> Unit,
    report: (@Composable () -> Unit)? = null, introduction: Boolean = false,
) {
    val strings = uiStrings()
    if (state.message == null && state.stopWarning == null && report == null) {
        RecordingPrompt(notice.text, enabled, onClick, introduction)
        return
    }
    NoticeAction(notice.text, strings.text(R.string.recording_consent).takeIf { state.message == null },
        strings.text(R.string.turn_on), enabled, onClick, report)
}

@Composable
internal fun ExpiringRecordingNotice(
    target: ExpiringRecording, modelsReady: Boolean, busy: Boolean, onOpenSettings: (String) -> Unit,
    onStart: (() -> Unit)? = null, onOpenDay: (LocalDate) -> Unit,
) {
    val strings = uiStrings()
    val format = uiFormat()
    val action = strings.text(when {
        target.day != null -> R.string.untranscribed_view
        !modelsReady -> R.string.untranscribed_check
        else -> R.string.untranscribed_retention
    })
    val warning = strings.text(R.string.untranscribed_due_today, format.dateAndClock(target.start),
        format.dateAndClock(target.deadline))
    val view = {
        if (target.day != null) onOpenDay(target.day)
        else onOpenSettings(if (modelsReady) SettingsRoutes.RETENTION else SettingsRoutes.SPEECH)
    }
    // A reminder can remain for hours. Keep the normal start action available when recording is off.
    if (onStart == null) NoticeAction(warning, null, action, !busy, view)
    else NoticeAction(warning, strings.text(R.string.recording_consent), strings.text(R.string.turn_on), !busy,
        onStart) { TextAction(action, onClick = view, enabled = !busy) }
}

@Composable
private fun NoticeAction(
    text: String, hint: String?, action: String, enabled: Boolean, onClick: () -> Unit,
    report: (@Composable () -> Unit)? = null,
) {
    val measure = rememberTextMeasurer()
    val style = MaterialTheme.typography.titleSmall.copy(lineBreak = LineBreak.Heading)
    val label = MaterialTheme.typography.labelLarge
    val hintStyle = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading)
    val copy: @Composable () -> Unit = {
        Text(text, color = tacitColors.ink, style = style)
        if (hint != null) Text(hint, style = hintStyle, color = tacitColors.muted)
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
        val showMark = hint != null && report == null
        val controls = (if (report == null) 60.dp else 120.dp) + if (showMark) 40.dp else 0.dp
        val room = constraints.maxWidth - measure.measure(action, label, softWrap = false).size.width -
            with(LocalDensity.current) { controls.roundToPx() }
        val stack = measure.measure(text, style, softWrap = false).size.width > room ||
            (hint != null && measure.measure(hint, hintStyle, maxLines = 2,
                constraints = Constraints(maxWidth = room)).hasVisualOverflow)
        if (stack) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                copy()
                FlowRow(Modifier.fillMaxWidth().padding(top = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
                    report?.invoke()
                    PrimaryButton(action, onClick, if (report == null) Modifier.fillMaxWidth() else Modifier, enabled)
                }
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                if (showMark) Icon(painterResource(R.drawable.ic_stat_tacit), null,
                    Modifier.size(28.dp), tint = tacitColors.faint)
                Column(Modifier.weight(1f)) { copy() }
                report?.invoke()
                PrimaryButton(action, onClick, enabled = enabled)
            }
        }
    }
}

/** A passing condition the user can't act on (the phone is playing sound, another app holds the mic). */
@Composable
internal fun NoticeText(text: String, pause: State<Float>?) {
    val colors = tacitColors
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        if (pause == null) Icon(PhIcons.Problem, null, Modifier.size(16.dp), tint = colors.attention)
        else Box(Modifier.size(32.dp, 20.dp).drawBehind {
            val width = size.height + (size.width - size.height) * pause.value
            drawRoundRect(colors.fill, Offset((size.width - width) / 2, 0f),
                Size(width, size.height), CornerRadius(size.height / 2))
        }, contentAlignment = Alignment.Center) {
            Icon(PhIcons.Pause, null, Modifier.size(14.dp), tint = colors.attention)
        }
        ReadingText(text, color = colors.muted, style = MaterialTheme.typography.bodyLarge.copy(lineBreak = LineBreak.Heading))
    }
}

/** Preserve the locale's word boundaries. The Chinese date units sit on the digits’ baseline. */
private fun dayLabel(date: String, zh: Boolean, narrow: Boolean = false): AnnotatedString {
    if (!zh) return AnnotatedString(date)
    val unit = SpanStyle(fontSize = if (narrow) 12.sp else 20.sp, fontWeight = FontWeight.Medium)
    return buildAnnotatedString {
        date.forEach { c ->
            when {
                c.isDigit() -> append(c)
                c == ' ' -> Unit
                else -> withStyle(unit) { append(c) }
            }
        }
    }
}

/** "Today, Friday" under the date; earlier years are already in the date itself. */
@Composable
internal fun TimelineDayNote(day: LocalDate, today: LocalDate) {
    val strings = uiStrings()
    val locale = if (uiFormat().lang == AppLang.ZH) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val weekday = day.format(DateTimeFormatter.ofPattern(strings.text(R.string.weekday_pattern), locale))
    val which = when (day) {
        today -> strings.text(R.string.today)
        today.minusDays(1) -> strings.text(R.string.yesterday)
        else -> null
    }
    val full = which?.let { strings.text(R.string.day_heading_note, it, weekday) } ?: weekday
    val measure = rememberTextMeasurer()
    val visible = which?.let { "$it · $weekday" } ?: weekday
    val style = MaterialTheme.typography.bodySmall.copy(fontSize = 15.sp, lineHeight = 20.sp)
    BoxWithConstraints {
        // Keep the arrow row steady even when “Yesterday” no longer fits at large text sizes.
        fun fits(label: String) = measure.measure(label, style, softWrap = false).size.width <= constraints.maxWidth
        val label = when {
            fits(visible) -> visible
            which != null && fits(which) -> which
            else -> day.dayOfWeek.getDisplayName(TextStyle.SHORT, locale).takeIf(::fits)
                ?: day.dayOfWeek.getDisplayName(TextStyle.NARROW, locale)
        }
        Text(label, Modifier.clearAndSetSemantics { contentDescription = full }, style = style, color = tacitColors.muted)
    }
}

@Composable
private fun readDayLabel(day: LocalDate, today: LocalDate, later: Boolean = false): String {
    val strings = uiStrings()
    if (!later && day == today.minusDays(1)) return strings.text(R.string.read_yesterday)
    val locale = if (uiFormat().lang == AppLang.ZH) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val pattern = if (day.year != today.year) R.string.day_heading_year else R.string.day_heading
    val date = day.format(DateTimeFormatter.ofPattern(strings.text(pattern), locale))
    return strings.text(if (later) R.string.read_next_available_day else R.string.read_previous_day,
        if (uiFormat().lang == AppLang.ZH) date.replace(" ", "") else date)
}

@Composable
private fun VoiceConfirmation(
    speaker: AudioSpeaker, enabled: Boolean, playing: Boolean, play: () -> Unit, mark: () -> Unit, ignore: () -> Unit,
) {
    val context = LocalActivity.current ?: return
    val seconds by produceState<Int?>(null, speaker.id, speaker.seconds) {
        value = withContext(Dispatchers.IO) {
            runCatching {
                val runtime = AudioRuntime.get(context)
                synchronized(runtime.lock) {
                    runtime.sample(speaker.id)?.let { (_, start, end, tail) ->
                        ((end - start + (tail?.samples ?: 0) + SAMPLE_RATE - 1) / SAMPLE_RATE).coerceAtLeast(1)
                    }
                }
            }.getOrNull()
        }
    }
    VoiceConfirmationCard(seconds, enabled, playing, play, mark, ignore)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun VoiceConfirmationCard(
    seconds: Int?, enabled: Boolean, playing: Boolean, play: () -> Unit, mark: () -> Unit, ignore: () -> Unit,
) {
    val strings = uiStrings()
    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(strings.text(R.string.voice_question), style = MaterialTheme.typography.titleLarge)
        SettingHint(strings.text(R.string.voice_question_hint))
        FlowRow(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.padding(end = 12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledIconButton(onClick = play, enabled = enabled,
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = if (playing) tacitColors.accent else tacitColors.fill,
                        contentColor = if (playing) tacitColors.onAccent else tacitColors.ink,
                    )) {
                    Crossfade(playing, animationSpec = Motion.quick(), label = "play") {
                        if (it) Icon(PhIcons.Stop, strings.text(R.string.preview_stop))
                        else Icon(PhIcons.Play, strings.text(R.string.preview_play))
                    }
                }
                seconds?.let { Caption(strings.quantity(R.plurals.sample_seconds, it, countLabel(it))) }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                PrimaryButton(strings.text(R.string.voice_yes), mark, enabled = enabled)
                TonalButton(strings.text(R.string.voice_no), ignore, enabled = enabled)
            }
        }
    }
}

private class OverviewWrite(val previous: String?) {
    var finished by mutableStateOf(false)
}

private class OverviewBaseline {
    var text: String? = null
    var visible = false
}

@Composable
private fun rememberOverviewWrite(text: String?, eligible: Boolean, inViewport: Boolean): OverviewWrite? {
    // Lives with the day, so an empty overview can be observed before the LazyColumn item exists.
    val previous = remember { OverviewBaseline() }
    val write = remember(text, eligible) {
        if (eligible && previous.visible && inViewport && text != null && text != previous.text)
            OverviewWrite(previous.text)
        else null
    }
    SideEffect {
        previous.text = text
        previous.visible = eligible && inViewport
    }
    LaunchedEffect(write, inViewport) {
        if (!inViewport) write?.finished = true
    }
    return write
}

@Composable
private fun OverviewText(text: String, write: OverviewWrite?, modifier: Modifier) {
    val style = dayOverviewStyle
    val ink = tacitColors.ink
    if (write == null) {
        Text(text, modifier, style = style, color = ink)
        return
    }

    var layout by remember(text) { mutableStateOf<TextLayoutResult?>(null) }
    val elapsed = remember(write) { Animatable(0f) }
    val oldFade = if (write.previous != null) Motion.OVERVIEW_OLD_OUT_MS else 0
    LaunchedEffect(write) {
        val lineCount = snapshotFlow { layout?.lineCount }.filterNotNull().first()
        val end = oldFade + (lineCount - 1).coerceAtLeast(0) * Motion.OVERVIEW_LINE_STAGGER_MS +
            Motion.OVERVIEW_SWEEP_MS + Motion.OVERVIEW_SETTLE_MS
        elapsed.animateTo(end.toFloat(), tween(end, easing = LinearEasing))
        write.finished = true
    }
    val showPrevious by remember(write) { derivedStateOf { elapsed.value < oldFade } }
    Box(modifier.fillMaxWidth()) {
        Text(
            text,
            Modifier.fillMaxWidth().graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }.drawWithContent {
                val result = layout ?: return@drawWithContent
                val time = elapsed.value - oldFade
                if (time <= 0f) return@drawWithContent
                drawContent()
                val edge = 48.dp.toPx()
                for (line in 0 until result.lineCount) {
                    val left = result.getLineLeft(line)
                    val right = result.getLineRight(line)
                    val top = if (line == 0) 0f else result.getLineTop(line)
                    val bottom = if (line == result.lineCount - 1) size.height else result.getLineTop(line + 1)
                    val lineTime = time - line * Motion.OVERVIEW_LINE_STAGGER_MS
                    val sweep = LinearEasing.at(lineTime, 0, Motion.OVERVIEW_SWEEP_MS)
                    val settle = Motion.MomentEaseOut.at(lineTime, Motion.OVERVIEW_SWEEP_MS, Motion.OVERVIEW_SETTLE_MS)
                    val front = left + (right - left) * sweep + edge * settle
                    val origin = Offset(0f, top)
                    val band = Size(size.width, bottom - top)
                    if (lineTime <= 0f) drawRect(Color.Transparent, origin, band, blendMode = BlendMode.DstIn)
                    else if (settle < 1f) drawRect(
                        Brush.horizontalGradient(
                            0f to Color.White,
                            0.5f to Color.White.copy(alpha = Motion.MomentEaseOut.transform(0.5f)),
                            1f to Color.Transparent,
                            startX = front - edge, endX = front,
                        ),
                        origin, band, blendMode = BlendMode.DstIn,
                    )
                }
            },
            style = style, color = ink,
            onTextLayout = { layout = it },
        )
        if (showPrevious) write.previous?.let {
            Text(it, Modifier.matchParentSize().wrapContentHeight(Alignment.Top, unbounded = true)
                .graphicsLayer { alpha = 1f - Motion.MomentEaseOut.at(elapsed.value, 0, oldFade) }
                .clearAndSetSemantics {},
                style = style, color = ink)
        }
    }
}

@Composable
internal fun UntranscribedAction(count: Int, hasText: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val caption = if (hasText) R.plurals.more_audio_without_voice else R.plurals.audio_without_voice
    Row(
        modifier.fillMaxWidth().heightIn(min = 48.dp).clip(MaterialTheme.shapes.small)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(top = 12.dp, bottom = 12.dp, end = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.padding(end = 8.dp).width(16.dp).height(1.dp).background(tacitColors.faint))
        Caption(uiStrings().quantity(caption, count, countLabel(count)), Modifier.weight(1f))
        Icon(PhIcons.Next, null, Modifier.size(16.dp), tint = tacitColors.muted)
    }
}

// Short timeline entries can share a surface across a phone viewport. Keep
// search and long passages on their own smaller prefetch budget.
internal fun timelineReaderRuns(lines: List<TimelineLine>, selected: String?) =
    readerRuns(lines, window = 10) { it.readerEligible() && (selected == null || it.key != selected) }

private fun TimelineLine.readerEligible(): Boolean {
    if (this !is TimelineLine.Row || member) return false
    val scene = (entry as? PhoneTimelineEntry.Local)?.row ?: return false
    return scene.callWarning == null && !scene.private
}

@Composable
private fun recordingPreview(
    scene: AudioConversationRow, summary: ConversationSummary?, description: String?, source: Boolean, hint: String?,
): ReaderRow {
    val format = uiFormat()
    val (from, to) = format.readingTimes(Instant.ofEpochMilli(scene.start), Instant.ofEpochMilli(scene.end))
    val title = summary?.title ?: (description ?: rememberedExcerpt(scene)).ifBlank { format.conversationTitle(scene.private) }
    val detail = summary?.let { description ?: it.summary }
    val label = listOfNotNull(if (to == null) from else "$from–$to",
        if (summary == null) uiStrings().text(R.string.timeline_draft) else null,
        if (source) format.sourceName(AUDIO_SOURCE) else uiStrings().text(R.string.recording), title, detail, hint).joinToString(", ")
    return ReaderRow("entry", title, from, to, detail = detail, byline = hint, label = label,
        draft = summary == null, subdued = scene.records.isEmpty(), sources = listOf(if (source) AUDIO_SOURCE else "recording"),
        lines = if (summary != null) MobileLayout.titleLines else timelinePreviewLines(normal = 3))
}

private fun recordingExcerpt(scene: AudioConversationRow): String =
    if (scene.records.isEmpty()) scene.untranscribedInfo?.ownWords.orEmpty().excerpt() else telltaleSentence(scene.records)

@Composable
private fun rememberedExcerpt(scene: AudioConversationRow): String =
    remember(scene.records, scene.untranscribedInfo?.ownWords) { recordingExcerpt(scene) }

@Composable
internal fun RecordedConversation(
    scene: AudioConversationRow, summary: ConversationSummary?, onConversation: (List<HistoryRecord>) -> Unit,
    modifier: Modifier, showsSource: Boolean, visible: Boolean, description: String?,
    target: LocalActivityTarget?, actions: LocalActivityMenuActions, member: Boolean = false,
    preview: ReaderRow? = null, rowHeight: Dp? = null, onHint: (() -> Unit)? = null,
    note: @Composable () -> Unit = {},
) {
    val format = uiFormat()
    val strings = uiStrings()
    val records = scene.records
    // Only the user's own words so far: shown faint until the whole conversation is transcribed.
    val ownWords = records.isEmpty()
    val title = preview?.text ?: summary?.title ?: (description ?: rememberedExcerpt(scene)).ifBlank { format.conversationTitle(scene.private) }
    val text = summary?.let { description ?: it.summary }
    val blocked = actions.explainBlockedEdit
    var menu by remember(target, blocked != null) { mutableStateOf(false) }
    val openMenu: () -> Unit = blocked ?: { menu = true }
    val open = { onConversation(records) }
    val interaction = if (target == null) Modifier.clickable(onClick = open)
        else Modifier.onPreviewKeyEvent { event ->
            if (event.nativeKeyEvent.keyCode != android.view.KeyEvent.KEYCODE_MENU &&
                !(event.key == Key.F10 && event.isShiftPressed)) return@onPreviewKeyEvent false
            if (event.type == KeyEventType.KeyUp) openMenu()
            true
        }.combinedClickable(
            onClick = open,
            onLongClickLabel = strings.text(if (blocked == null) R.string.activity_actions else R.string.activity_edit_blocked),
            onLongClick = openMenu,
        )
    Box {
        if (preview != null && rowHeight != null) {
            val hint = if (onHint == null) Modifier else Modifier.onGloballyPositioned {
                if (!it.boundsInWindow().isEmpty) onHint()
            }
            Spacer(modifier.then(interaction).fillMaxWidth().height(rowHeight).then(hint)
                .semantics { contentDescription = preview.label.orEmpty() })
        } else {
            val (from, to) = if (preview?.time != null) preview.time to preview.until
                else format.readingTimes(Instant.ofEpochMilli(scene.start), Instant.ofEpochMilli(scene.end))
            // When NSH cannot lay out a local entry, keep the same waveform
            // in the headline. Mixed timelines already have a phone source.
            val wave: (@Composable () -> Unit)? = if (preview == null || showsSource) null else {
                {
                    Icon(painterResource(R.drawable.src_wave), strings.text(R.string.recording),
                        Modifier.size(17.dp), tint = tacitColors.muted)
                }
            }
            TimelineReadingRow(from, to, summary == null, visible, modifier.then(interaction),
                sources = if (showsSource) listOf(AUDIO_SOURCE) else emptyList(), private = scene.private, member = member,
                trailing = wave,
            ) { badges ->
                DraftTextSwap(title, text, summary == null, visible) { title, text, titleLayer, descriptionLayer ->
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        TimelineHeadline(badges) {
                            Text(title, titleLayer, style = if (member) MaterialTheme.typography.titleSmall else timelineTitleStyle,
                                color = if (ownWords) tacitColors.muted else tacitColors.ink,
                                maxLines = if (summary == null) timelinePreviewLines(member, 4) else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis)
                        }
                        if (!text.isNullOrBlank()) ReadingText(text, descriptionLayer, style = timelineSummaryStyle,
                            maxLines = timelinePreviewLines(member), overflow = TextOverflow.Ellipsis)
                    }
                }
                scene.callWarning?.let { Caption(strings.text(it.message), color = tacitColors.attention) }
                note()
            }
        }
        if (target != null && blocked == null) TacitMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text(strings.text(R.string.activity_rewrite)) }, onClick = {
                menu = false
                actions.rewrite(target, description ?: summary?.summary ?: recordingExcerpt(scene))
            })
            DropdownMenuItem(text = { Text(strings.text(R.string.activity_delete), color = tacitColors.attention) }, onClick = {
                menu = false
                actions.delete(target)
            })
        }
    }
}

/**
 * What closes a day: an empty page gets its one line, and the way to an available day sits under that line;
 * a day with content ends with the way to the day before as its last row.
 */
internal data class DayEnd(val emptyLine: Boolean, val underEmptyLine: LocalDate?, val earlierAtEnd: LocalDate?)

internal fun dayEnd(
    loaded: Boolean, loadFailed: Boolean, hasRecords: Boolean, before: LocalDate?, after: LocalDate? = null,
    cleanupVisible: Boolean = false,
): DayEnd {
    // The cleanup notice replaces the empty hint, never the link to an earlier day.
    if (cleanupVisible) return DayEnd(false, null, before)
    val empty = loaded && !loadFailed && !hasRecords
    return DayEnd(empty, (before ?: after).takeIf { empty }, before.takeIf { loaded && !loadFailed && hasRecords })
}
