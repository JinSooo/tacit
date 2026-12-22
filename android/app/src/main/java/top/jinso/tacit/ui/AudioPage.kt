package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.DiagnosticCategory
import top.jinso.tacit.R
import androidx.compose.ui.platform.LocalUriHandler
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import java.util.Locale
import java.time.format.DateTimeFormatter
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
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.activity.compose.LocalActivity
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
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
    onOpenSearch: () -> Unit,
    onConversation: (List<HistoryRecord>) -> Unit,
    localDays: LocalConversationDays,
    timeline: Map<LocalDate, LocalTimelineDay>,
    staleSync: Instant?,
    clock: TimelineClock,
    day: LocalDate,
    onDay: (LocalDate) -> Unit,
    onTimelineItem: (PhoneTimelineEntry.Shared, LocalDate, String?) -> Unit,
    macRemoved: Boolean,
    recordingsLoadFailed: Boolean,
    retryRecordings: () -> Unit,
    organizeNow: OrganizeNowAction?,
    health: CollectionHealth?,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val activity=LocalActivity.current ?: return
    val callWarning = if (day == clock.today) callTrialWarning() else null
    val audio=remember{AudioController(app)};val scope=rememberCoroutineScope()
    var state by remember{mutableStateOf(audio.state())}
    var busy by remember { mutableStateOf(false) }
    val preparation by audio.modelPreparation.collectAsState()
    val downloadModels = { startSpeechModelDownload(audio, strings, notify) }
    val recorded = reading.recorded
    // 展开的零碎内容只留当天的，换天后收起。
    LaunchedEffect(day) { reading.openFolds = reading.openFolds.filterTo(HashSet()) { it.startsWith("$day|") } }
    val loaded = recorded != null
    val rows = recorded?.rows.orEmpty()
    val localRoots = recorded?.localRootIds.orEmpty()
    val mixedRoots = remember(timeline, localRoots) { mixedActivityRoots(timeline.values, localRoots) }
    val editHints = app.prefs.editHints
    val activityActions = localActivityDialogs(app, day, notify) { deleted ->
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
        // Opening Tacit picks recording back up after a reboot or a system stop, unless the user turned it off.
        if (app.prefs.audioCaptureWanted && !audio.state().recording &&
            activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        ) owner?.lifecycle?.withResumed {
            runCatching { audio.resume(activity) }
            state = audio.state()
        }
    }
    LaunchedEffect(owner, resumed) {
        owner?.lifecycle?.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            audio.changes.collect { state = audio.state() }
        }
    }
    val playingSpeaker by audio.playingSpeaker.collectAsState()
    val manualTranscriptions by audio.manualTranscriptions.collectAsState()
    val toggleSample = rememberSampleToggle(audio, notify)
    var sheetMessage by remember { mutableStateOf<String?>(null) }
    val toggleConversationSample: (AudioConversationRow) -> Unit = { scene ->
        val loading = audio.playConversationSample(scene.conversationId, scene.untranscribedClipIds.toSet())
        scope.launch {
            try { withContext(Dispatchers.IO) { loading.get() } }
            catch (error: CancellationException) { throw error }
            catch (_: Exception) {
                val msg = strings.text(R.string.preview_unavailable)
                sheetMessage = msg
                notify(msg)
            }
        }
    }
    // Each day has its own cards, so a sample playing for the old day would keep going with no stop button in sight.
    var untranscribedDay by rememberSaveable { mutableStateOf<Long?>(null) }
    val showUntranscribed = untranscribedDay == day.toEpochDay()
    // Null is everything from that day; a row with the user's own words opens just its conversation.
    var untranscribedIds by rememberSaveable { mutableStateOf<ArrayList<String>?>(null) }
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
    val availableDays = (local.keys + untranscribedByDay.keys + timeline.keys + continuedDays).filterTo(mutableSetOf()) { it <= today }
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
                    is PhoneTimelineEntry.Local -> add(phone)
                    is PhoneTimelineEntry.Shared -> entry.segment.item.devices.mapTo(this, ::deviceKind)
                }
            }
        }.sorted()
    }
    // Keep the choice across days, but never apply a filter the reader cannot see or clear.
    val activeDevice = selectedDevice?.takeIf { devices.size > 1 && it in devices }

    var listScrolled by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize()) {
        // The date bar stays put while the day below changes, so the arrows never move under a finger.
        // Row one: the date, device filter, search and settings. Row two: which day it is, and the day
        // arrows on the same line, so the arrows sit beside the words they change instead of hanging below them.
        Column(Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, top = 8.dp)) {
            TimelineDateBar(day, today, devices, activeDevice, onDevice = { selectedDevice = it },
                onDate = { showDatePicker = true }, onSearch = onOpenSearch, onSettings = { onOpenSettings(null) })
            // Keep search/settings and the day arrows in separate, full-height touch targets.
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Crossfade(day, Modifier.weight(1f), animationSpec = Motion.quick(), label = "day-note") {
                    val full = dayNote(it, today)
                    val measure = rememberTextMeasurer()
                    val style = MaterialTheme.typography.bodySmall
                    BoxWithConstraints {
                        val fits = measure.measure(full, style, softWrap = false).size.width <= constraints.maxWidth
                        val short = when (it) {
                            today -> strings.text(R.string.today)
                            today.minusDays(1) -> strings.text(R.string.yesterday)
                            else -> full
                        }
                        Caption(if (fits) full else short, Modifier.clearAndSetSemantics { contentDescription = full })
                    }
                }
                // Left of the arrows: between them it would slide under a finger that taps "previous day" twice.
                if (day != today) TextAction(strings.text(R.string.today), { onDay(today) })
                // With nowhere to go (the first day) the arrows would only be grey placeholders.
                if (earlier != null || later != null) {
                    val earlierTint by animateColorAsState(if (earlier != null) tacitColors.muted else tacitColors.faint, Motion.quick(), label = "earlier")
                    val laterTint by animateColorAsState(if (later != null) tacitColors.muted else tacitColors.faint, Motion.quick(), label = "later")
                    IconButton(onClick = { earlier?.let(onDay) }, enabled = earlier != null) {
                        Icon(PhIcons.Previous, strings.text(R.string.previous_day), tint = earlierTint)
                    }
                    IconButton(onClick = { later?.let(onDay) }, enabled = later != null) {
                        Icon(PhIcons.Next, strings.text(R.string.next_day), tint = laterTint)
                    }
                }
            }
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
            val groups = if (visibleDevice == null && day == selectedDate) allGroups else
                remember(localDays, day, timeline, localRoots, visibleDevice, phone, zone) { localDays.groupsFor(day, timeline, localRoots, visibleDevice, phone, zone) }
            val entries = groups.flatMap { it.members }
            val withOwnWords = remember(localDays, timeline, visibleDevice) { localDays.withOwnWords(timeline, visibleDevice) }
            LazyColumn(Modifier.fillMaxSize().background(tacitColors.paper), state = listState,
                contentPadding = PaddingValues(start = 20.dp, end = 8.dp, bottom = 32.dp)) {
        // The list holds on to its first row, so without this the overview would arrive out of sight above a notice.
        item(key = "top") { Spacer(Modifier.height(1.dp)) }
        if (visibleDevice != null) item(key = "device") {
            SelectedTimelineDevice(visibleDevice, Modifier.itemMotion(this)) { selectedDevice = null }
        }
        // Recording problems are about now, so they lead today's page and stay out of the way of past days.
        if (callWarning != null) item(key = "call-warning") {
            Box(Modifier.itemMotion(this).padding(end = 12.dp, top = 8.dp)) {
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
        if (notice != null) item(key = "notice") {
            Box(Modifier.itemMotion(this).padding(end = 12.dp, top = 8.dp)) {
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
                            notice.start -> RecordingStartAction(notice, state, !busy, startRecording,
                                report = if (readFailed) { { ReportAction(reportRecording) } } else null,
                            )
                            route != null && readFailed -> Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.weight(1f)) { NoticeRow(notice.text) { onOpenSettings(route) } }
                                ReportAction(reportRecording)
                            }
                            route != null -> NoticeRow(notice.text) { onOpenSettings(route) }
                            notice.openNotifications -> NoticeRow(notice.text) { openSystemPage(activity, SystemPage.NOTIFICATIONS, notify) }
                            else -> NoticeText(notice.text)
                        }
                    }
                    is RecordingNotice.Models -> RecordingModelNotice(
                        notice, preparation, downloadModels, audio::cancelModelDownload,
                        onRetry = { app.recentOperations.record(DiagnosticButton.RETRY) },
                    )
                    RecordingNotice.VoiceWaiting -> Text(
                        strings.text(R.string.voice_waiting_for_speech),
                        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        color = tacitColors.muted,
                    )
                }
            }
        }
        // 页首只出一行：录音问题优先，没有问题时才提示新版本。
        val available = update.available
        if (day == today && notice == null && callWarning == null && available != null) item(key = "update") {
            Box(Modifier.itemMotion(this).padding(end = 12.dp, top = 8.dp)) {
                Surface(color = tacitColors.fill, shape = MaterialTheme.shapes.medium) {
                    UpdateControls(app, available, update.install, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), home = true)
                }
            }
        }
        if (day == today && organizeNow != null) {
            item(key = "organize-now") {
                OrganizeNowLine(organizeNow, filtered = visibleDevice != null, Modifier.itemMotion(this).padding(end = 12.dp))
            }
        } else if (visibleDevice == null && overview != null) {
            item(key = "overview") {
                val modifier = when {
                    overviewWrite != null && overviewWrite.previous == null -> Modifier
                    reduceMotion -> Modifier.animateItem(fadeInSpec = Motion.quick(), placementSpec = null, fadeOutSpec = Motion.quick())
                    else -> Modifier.itemMotion(this)
                }
                OverviewText(overview, overviewWrite?.takeIf { overviewInViewport && !it.finished },
                    modifier.padding(top = 8.dp, end = 12.dp, bottom = 12.dp))
            }
        }
        if (candidate != null) item(key = "voice-${candidate.id}") {
                    Column(Modifier.itemMotion(this).padding(top = 12.dp, end = 12.dp)) {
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
        val closing = dayEnd(loaded, recordingsLoadFailed, day in availableDays,
            availableDays.filter { it < day }.maxOrNull(), availableDays.filter { it > day }.minOrNull())
        if ((!loaded && !recordingsLoadFailed) || busy) item(key = "progress") { ProgressLine(Modifier.itemMotion(this).padding(end = 12.dp, top = 8.dp)) }
        if (recordingsLoadFailed) item(key = "failed") {
            ReadRetryRow(
                strings.text(R.string.recordings_unavailable), {
                    app.recentOperations.record(DiagnosticButton.RETRY)
                    retryRecordings()
                },
                Modifier.itemMotion(this).padding(top = 8.dp, end = 12.dp),
            )
        } else if (closing.emptyLine) item(key = "empty") {
            // A whole empty page gets one serif line, centred a little above the middle of what is left; the way to
            // the day before sits right under it, so the two read as one thing.
            Column(Modifier.itemMotion(this).fillParentMaxWidth().fillParentMaxHeight(0.6f).padding(end = 12.dp),
                verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                val empty = if (availableDays.isEmpty() && day == today)
                    firstRecordingHint(state, voice, notice) else R.string.day_without_records
                Text(strings.text(empty), style = MaterialTheme.typography.titleLarge,
                    fontFamily = FontFamily.Serif, fontWeight = FontWeight.Normal, color = tacitColors.muted,
                    textAlign = TextAlign.Center)
                closing.underEmptyLine?.let { target ->
                    Spacer(Modifier.height(12.dp))
                    TextAction(readDayLabel(target, today, later = target > day), { onDay(target) }, color = tacitColors.accent)
                }
            }
        }
        val hasEditableActivity = entries.any { it.editableActivity(localRoots, mixedRoots) != null }
        val lines = timelineLines(groups, reading.openFolds, day, zone)
        // 编辑提示放在第一段普通内容下面，不放在折叠行或专注块下。
        val hintKey = lines.firstOrNull { line ->
            line is TimelineLine.Row && !line.focus && (line.entry as? PhoneTimelineEntry.Local)?.row?.records?.isEmpty() != true
        }?.key
        lines.forEachIndexed { index, line ->
            item(key = line.key) {
                val entry = (line as? TimelineLine.Row)?.entry
                val summary = (entry as? PhoneTimelineEntry.Local)?.row?.key?.let { recorded?.summaries?.get(it) }
                // 还没整理的段（草稿、手机上还没写总结的对话）用空心点。
                val draft = when (entry) {
                    is PhoneTimelineEntry.Local -> summary == null
                    is PhoneTimelineEntry.Shared -> entry.segment.item.draft
                    null -> ((line as? TimelineLine.Activity)?.group?.latest as? PhoneTimelineEntry.Shared)?.segment?.item?.draft == true
                }
                val rowInViewport by remember(listState, line.key) {
                    derivedStateOf { listState.layoutInfo.visibleItemsInfo.any { it.key == line.key } }
                }
                val visible = dayVisible && rowInViewport
                val axis = Modifier.itemMotion(this)
                    .timelineAxis(index == 0, index == lines.lastIndex, draft, visible, muted = line is TimelineLine.Fold)
                Column(axis) {
                    val toggle = {
                        reading.openFolds = if (line.key in reading.openFolds) reading.openFolds - line.key else reading.openFolds + line.key
                    }
                    when {
                        line is TimelineLine.Fold -> TimelineFoldedRow(line.entries.size, line.open, Modifier, toggle)
                        line is TimelineLine.Activity -> TimelineActivityRow(line, recorded, toggle)
                        entry is PhoneTimelineEntry.Local -> RecordedConversation(
                            // 和其他来源的段混排时才标手机录音图标；只有本机录音时不用强调。
                            entry.row, summary, { records ->
                                if (records.isNotEmpty()) onConversation(records) else {
                                    sheetMessage = null
                                    untranscribedIds = arrayListOf(entry.row.conversationId)
                                    untranscribedDay = day.toEpochDay()
                                }
                            }, Modifier,
                            showsSource = dayTimeline != null, visible = visible,
                            description = recorded?.activityDescriptions?.get(entry.row.key),
                            target = entry.editableActivity(localRoots, mixedRoots),
                            actions = activityActions,
                        )
                        entry is PhoneTimelineEntry.Shared -> ProjectedTimelineRow(
                            entry.segment.item, Modifier, visible, dim = (line as TimelineLine.Row).dim, member = line.member, segment = entry.segment,
                        ) { onTimelineItem(entry, entry.start.atZone(zone).toLocalDate(), visibleDevice) }
                    }
                    if (entry is PhoneTimelineEntry.Shared) {
                        entry.localRows.mapNotNull { it.callWarning }.distinct().forEach { warning ->
                            Caption(strings.text(warning.message),
                                Modifier.padding(start = format.timelineInset.dp, end = 12.dp, bottom = 12.dp),
                                color = tacitColors.attention)
                        }
                    }
                    if (line.key == hintKey && editHints.shouldShow(EditHints.Kind.TIMELINE, hasEditableActivity)) {
                        EditHintLabel(
                            editHints, EditHints.Kind.TIMELINE, dayVisible,
                            Modifier.padding(start = format.timelineInset.dp, end = 12.dp, bottom = 12.dp),
                        )
                    }
                }
            }
        }
        val untranscribed = untranscribedByDay[day].orEmpty().filterNot { it.conversationId in withOwnWords }
        if (untranscribed.isNotEmpty()) item(key = "untranscribed-$day") {
            UntranscribedAction(untranscribed.size, entries.isNotEmpty(), Modifier.itemMotion(this)) {
                sheetMessage = null
                untranscribedIds = untranscribed.mapTo(ArrayList()) { it.conversationId }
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
                Box(Modifier.itemMotion(this).padding(top = 16.dp, start = (format.timelineInset - 12).dp)) {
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
        val shown = untranscribedIds?.let { ids -> untranscribedByDay.values.flatten().filter { it.conversationId in ids } }
            ?: untranscribedByDay[day].orEmpty()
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
            busy = busy,
            playingKey = playingSpeaker,
            statuses = manualTranscriptions,
            statusMessage = sheetMessage,
            onTogglePlay = { id ->
                untranscribedForDay.firstOrNull { it.conversationId == id }?.let(toggleConversationSample)
            },
            onTranscribe = { scene ->
                audio.stopPlayback()
                scope.launch {
                    busy = true
                    try {
                        val targetClips = scene.untranscribedClipIds.toSet()
                        withContext(Dispatchers.IO) {
                            audio.transcribeConversation(scene.conversationId, targetClips).get()
                        }
                        val msg = strings.text(
                            if (state.modelsReady) R.string.transcribe_queued else R.string.transcribe_queued_models_missing,
                        )
                        sheetMessage = msg
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        sheetMessage = strings.text(R.string.operation_failed)
                    } finally {
                        busy = false
                    }
                }
            },
            onRetry = { scene ->
                app.recentOperations.record(DiagnosticButton.RETRY)
                audio.stopPlayback()
                scope.launch {
                    busy = true
                    try {
                        withContext(Dispatchers.IO) {
                            audio.retryConversationTranscription(scene.conversationId).get()
                        }
                        val msg = strings.text(
                            if (state.modelsReady) R.string.transcribe_queued else R.string.transcribe_queued_models_missing,
                        )
                        sheetMessage = msg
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
                audio.stopPlayback()
                scope.launch {
                    busy = true
                    try {
                        val result = withContext(Dispatchers.IO) { audio.deleteConversationAudio(scene.conversationId).get() }
                        val msg = when (result) {
                            DeleteConversationAudioResult.DELETED -> strings.text(R.string.deleted)
                            DeleteConversationAudioResult.ALREADY_TRANSCRIBED -> strings.text(R.string.untranscribed_already_transcribed)
                            DeleteConversationAudioResult.NOT_FOUND -> strings.text(R.string.untranscribed_already_removed)
                        }
                        sheetMessage = msg
                        notify(msg)
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) {
                        sheetMessage = strings.text(R.string.delete_retry)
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
    val (shiftIn, shiftOut) = with(LocalDensity.current) { 24.dp.roundToPx() to 16.dp.roundToPx() }
    val reduceMotion = LocalReduceMotion.current
    // Keep the outgoing day’s filter while it slides out. Changing only the filter keeps the same list.
    AnimatedContent(day to device, contentKey = { it.first }, transitionSpec = {
        dayTransform(later = targetState.first > initialState.first, shiftIn, shiftOut, reduceMotion)
    }, label = "day") { (date, filter) -> content(date, filter) }
}

@Composable
internal fun TimelineDateBar(
    day: LocalDate, today: LocalDate, devices: List<String>, selected: String?,
    onDevice: (String?) -> Unit, onDate: () -> Unit, onSearch: () -> Unit, onSettings: () -> Unit,
) {
    val strings = uiStrings()
    Row(Modifier.fillMaxWidth().zIndex(1f), verticalAlignment = Alignment.CenterVertically) {
        Box(
            Modifier.weight(1f).heightIn(min = 48.dp).clip(MaterialTheme.shapes.small)
                .clickable(role = Role.Button, onClickLabel = strings.text(R.string.select_date), onClick = onDate),
            contentAlignment = Alignment.CenterStart,
        ) {
            Crossfade(day, animationSpec = Motion.quick(), label = "day-title") { DayTitle(it, today) }
        }
        if (devices.size > 1) DeviceFilter(devices, selected, onDevice)
        IconButton(onClick = onSearch) {
            Icon(PhIcons.Search, strings.text(R.string.search), tint = tacitColors.muted)
        }
        IconButton(onClick = onSettings) {
            Icon(PhIcons.Settings, strings.text(R.string.settings), tint = tacitColors.muted)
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
    !state.recording && state.stopWarning != null -> RecordingNotice.Problem(
        strings.text(state.stopWarning), route = Sources.AUDIO.takeUnless { microphoneGranted }, start = microphoneGranted,
    )
    !microphoneGranted && (wanted || state.recording) ->
        RecordingNotice.Problem(strings.text(R.string.microphone_ungranted), Sources.AUDIO)
    state.message == R.string.recording_storage_paused ->
        RecordingNotice.Problem(strings.text(R.string.recording_storage_paused))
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
    Surface(color = tacitColors.fill, shape = MaterialTheme.shapes.medium) {
        val padding = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
        if (notice == RecordingNotice.Models.DOWNLOAD) {
            Column(padding.fillMaxWidth()) {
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
    report: (@Composable () -> Unit)? = null,
) {
    val strings = uiStrings()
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
    Surface(color = tacitColors.fill, shape = MaterialTheme.shapes.medium) {
        val measure = rememberTextMeasurer()
        val style = MaterialTheme.typography.bodyLarge
        val label = MaterialTheme.typography.labelLarge
        val copy: @Composable () -> Unit = {
            Text(text, color = tacitColors.ink, style = style.copy(lineBreak = LineBreak.Heading))
            if (hint != null) Text(hint, style = MaterialTheme.typography.bodySmall.copy(lineBreak = LineBreak.Heading),
                color = tacitColors.muted)
        }
        BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            val labels = measure.measure(text, style, softWrap = false).size.width +
                measure.measure(action, label, softWrap = false).size.width
            val controls = if (report == null) 60.dp else 120.dp
            if (labels + with(LocalDensity.current) { controls.roundToPx() } > constraints.maxWidth) {
                Column(Modifier.fillMaxWidth()) {
                    copy()
                    FlowRow(Modifier.fillMaxWidth().padding(top = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
                        report?.invoke()
                        PrimaryButton(action, onClick, enabled, if (report == null) Modifier.fillMaxWidth() else Modifier)
                    }
                }
            } else {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) { copy() }
                    report?.invoke()
                    PrimaryButton(action, onClick, enabled)
                }
            }
        }
    }
}

/** A passing condition the user can't act on (the phone is playing sound, another app holds the mic). */
@Composable
private fun NoticeText(text: String) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(PhIcons.Problem, null, Modifier.size(16.dp), tint = tacitColors.attention)
        Text(text, color = tacitColors.muted)
    }
}

/** Serif date as the day's anchor. In Chinese the digits carry it and 月/日 step down to the title size, as on the Mac. */
@Composable
private fun DayTitle(day: LocalDate, today: LocalDate) {
    val strings = uiStrings()
    val zh = uiFormat().lang == AppLang.ZH
    val locale = if (zh) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val pattern = if (day.year != today.year) R.string.day_heading_year else R.string.day_heading
    val date = day.format(DateTimeFormatter.ofPattern(strings.text(pattern), locale))
    val unit = MaterialTheme.typography.titleLarge.fontSize
    val text = if (!zh) AnnotatedString(date) else buildAnnotatedString {
        date.replace(" ", "").forEach { c ->
            if (c.isDigit()) append(c) else withStyle(SpanStyle(fontSize = unit)) { append(c) }
        }
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(text, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.headlineMedium,
            fontFamily = FontFamily.Serif, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Icon(PhIcons.Down, null, Modifier.size(20.dp), tint = tacitColors.muted)
    }
}

/** "Today, Friday" under the date; earlier years are already in the date itself. */
@Composable
private fun dayNote(day: LocalDate, today: LocalDate): String {
    val strings = uiStrings()
    val locale = if (uiFormat().lang == AppLang.ZH) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val weekday = day.format(DateTimeFormatter.ofPattern(strings.text(R.string.weekday_pattern), locale))
    val which = when (day) {
        today -> strings.text(R.string.today)
        today.minusDays(1) -> strings.text(R.string.yesterday)
        else -> null
    }
    return which?.let { strings.text(R.string.day_heading_note, it, weekday) } ?: weekday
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
    // While the sample plays the button stops it and the wave lights up; the controller says when it ends.
    val wave by animateColorAsState(if (playing) tacitColors.accent else tacitColors.faint, Motion.quick(), label = "wave")
    GroupCard {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(strings.text(R.string.voice_question), style = MaterialTheme.typography.titleLarge)
            Caption(strings.text(R.string.voice_question_hint))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                FilledIconButton(onClick = play, enabled = enabled,
                    colors = IconButtonDefaults.filledIconButtonColors(containerColor = tacitColors.fill, contentColor = tacitColors.ink)) {
                    Crossfade(playing, animationSpec = Motion.quick(), label = "play") {
                        if (it) Icon(PhIcons.Stop, strings.text(R.string.preview_stop)) else Icon(PhIcons.Play, strings.text(R.string.preview_play))
                    }
                }
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    listOf(6, 12, 18, 10, 22, 14, 8, 16, 24, 12, 6, 14, 20, 10, 16, 8, 12, 18, 10, 6).forEach { height ->
                        Box(Modifier.width(3.dp).height(height.dp).background(wave, CircleShape))
                    }
                }
                seconds?.let { Caption(strings.quantity(R.plurals.sample_seconds, it, countLabel(it))) }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PrimaryButton(strings.text(R.string.voice_yes), mark, enabled)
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
    val style = MaterialTheme.typography.titleLarge
    val ink = tacitColors.ink
    if (write == null) {
        Text(text, modifier, style = style, fontFamily = FontFamily.Serif, fontWeight = FontWeight.Normal, color = ink)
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
            style = style, fontFamily = FontFamily.Serif, fontWeight = FontWeight.Normal, color = ink,
            onTextLayout = { layout = it },
        )
        if (showPrevious) write.previous?.let {
            Text(it, Modifier.matchParentSize().wrapContentHeight(Alignment.Top, unbounded = true)
                .graphicsLayer { alpha = 1f - Motion.MomentEaseOut.at(elapsed.value, 0, oldFade) }
                .clearAndSetSemantics {},
                style = style, fontFamily = FontFamily.Serif, fontWeight = FontWeight.Normal, color = ink)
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
        Box(Modifier.width(uiFormat().timelineInset.dp)) {
            Box(Modifier.width(16.dp).height(1.dp).background(tacitColors.faint))
        }
        Caption(uiStrings().quantity(caption, count, countLabel(count)), Modifier.weight(1f))
        Icon(PhIcons.Next, null, Modifier.size(16.dp), tint = tacitColors.muted)
    }
}

@Composable
internal fun RecordedConversation(
    scene: AudioConversationRow, summary: ConversationSummary?, onConversation: (List<HistoryRecord>) -> Unit,
    modifier: Modifier, showsSource: Boolean, visible: Boolean, description: String?,
    target: LocalActivityTarget?, actions: LocalActivityMenuActions,
) {
    val format = uiFormat()
    val strings = uiStrings()
    val records = scene.records
    // Only the user's own words so far: shown faint until the whole conversation is transcribed.
    val ownWords = records.isEmpty()
    val draftExcerpt = when {
        summary != null -> ""
        ownWords -> scene.untranscribedInfo?.ownWords.orEmpty().excerpt()
        else -> telltaleSentence(records)
    }
    val title = summary?.title ?: (description ?: draftExcerpt).ifBlank { format.conversationTitle(scene.private) }
    val text = summary?.let { description ?: it.summary }
    var menu by remember(target) { mutableStateOf(false) }
    val open = { onConversation(records) }
    val interaction = if (target == null) Modifier.clickable(onClick = open)
        else Modifier.onPreviewKeyEvent { event ->
            if (event.nativeKeyEvent.keyCode != android.view.KeyEvent.KEYCODE_MENU &&
                !(event.key == Key.F10 && event.isShiftPressed)) return@onPreviewKeyEvent false
            if (event.type == KeyEventType.KeyUp) menu = true
            true
        }.combinedClickable(
            onClick = open,
            onLongClickLabel = strings.text(R.string.activity_actions),
            onLongClick = { menu = true },
        )
    Box {
        val (from, to) = format.readingTimes(Instant.ofEpochMilli(scene.start), Instant.ofEpochMilli(scene.end))
        TimelineRowLayout(modifier.fillMaxWidth().heightIn(min = 56.dp).then(interaction)
            .padding(top = 12.dp, bottom = 12.dp, end = 12.dp), from, to) {
            Column(Modifier.weight(1f).alpha(if (ownWords) 0.6f else 1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                // A phone-only draft uses its excerpt or rewritten description in the main text slot.
                DraftTextSwap(title, text, summary == null, visible) { title, text, titleLayer, descriptionLayer ->
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row {
                            val excerpt = format.stackTimes && summary == null && !showsSource
                            Text(title, Modifier.weight(1f).then(titleLayer),
                                style = if (excerpt) MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium)
                                    else MaterialTheme.typography.titleLarge,
                                maxLines = if (format.stackTimes) 4 else 2, overflow = TextOverflow.Ellipsis)
                            if (showsSource || scene.private) TitleLineMarks {
                                if (showsSource) SourceIcon(AUDIO_SOURCE, 16.dp)
                                if (scene.private) PrivacyLock()
                            }
                        }
                        if (text != null) Text(text, descriptionLayer, color = tacitColors.readingBody,
                            style = readingTextStyle, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
                scene.callWarning?.let { Caption(strings.text(it.message), color = tacitColors.attention) }
            }
        }
        if (target != null) TacitMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text(strings.text(R.string.activity_rewrite)) }, onClick = {
                menu = false
                actions.rewrite(target, description ?: summary?.summary ?: draftExcerpt)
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

internal fun dayEnd(loaded: Boolean, loadFailed: Boolean, hasRecords: Boolean, before: LocalDate?, after: LocalDate? = null): DayEnd {
    val empty = loaded && !loadFailed && !hasRecords
    return DayEnd(empty, (before ?: after).takeIf { empty }, before.takeIf { loaded && !loadFailed && hasRecords })
}
