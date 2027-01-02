package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.merge

import android.view.ViewTreeObserver
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.EnterExitState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.BiasAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.withResumed
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.AudioCleanupProblem
import top.jinso.tacit.audio.RecordDeletionResult
import top.jinso.tacit.audio.AudioRuntime
import top.jinso.tacit.audio.shouldResumeRecording
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.sync.deviceKind
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.MacStatus
import top.jinso.tacit.sync.TimelineSnapshot
import top.jinso.tacit.data.SharedGrant
import top.jinso.tacit.sync.SharedWrite
import top.jinso.tacit.sync.pendingSharedWrites
import top.jinso.tacit.data.sharedGrant
import top.jinso.tacit.sync.localDays
import top.jinso.tacit.ui.components.*
import top.jinso.tacit.ui.onboarding.*
import java.time.LocalDate

@Composable
internal fun TacitRoot(
    app: TacitApp, resumed: Int, timeline: TimelineSnapshot, clock: TimelineClock,
    openConnection: Boolean = false, connectionOpened: () -> Unit = {},
) =
    TacitTheme(app.prefs.appearance.collectAsState().value) {
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    val activity = LocalActivity.current as ViewModelStoreOwner
    val reading = remember(activity) { ViewModelProvider(activity)[ReadingModel::class.java] }
    val opened = remember(app) { mutableStateOf<Vault?>(null) }
    var vault by opened
    var locked by remember { mutableStateOf(false) }
    var retrying by remember { mutableStateOf(false) }
    var openAttempt by remember { mutableIntStateOf(0) }
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    var hubRoute by rememberSaveable { mutableStateOf<String?>(null) }
    var healthRefresh by remember { mutableIntStateOf(0) }
    val health = rememberCollectionHealth(app, resumed, healthRefresh)
    var connectionRetry by remember { mutableIntStateOf(0) }
    val connection by rememberConnection(app, vault, resumed, connectionRetry)
    val mac = connection?.getOrNull()
    val detail = reading.detail
    val mediaTarget = reading.media
    val media by app.media.items.collectAsState()
    LaunchedEffect(vault, resumed) {
        if (vault != null) withContext(Dispatchers.IO) { app.media.load() }
    }
    val conversation = reading.conversation
    val search = reading.search
    val searchTarget = reading.searchTarget
    var askOriginal by remember { mutableStateOf<OriginalSelection?>(null) }
    val destination = mac?.destination
    LaunchedEffect(mac != null, destination) {
        if (mac != null && askOriginal?.destination != destination) askOriginal = null
    }
    val timelineDays = remember(timeline.days, clock, destination) {
        if (destination == null) emptyMap() else timeline.localDays(clock.now, clock.zone)
    }
    // A null selection follows the device's today, including after a resume or midnight.
    var dayEpoch by rememberSaveable { mutableStateOf<Long?>(null) }
    val day = clock.selectedDay(dayEpoch?.let(LocalDate::ofEpochDay))
    var selectedItem by remember { mutableStateOf<SharedTimelineSelection?>(null) }
    val recorded = reading.recorded
    val linkedDay = selectedItem?.day
    val window = remember(day, clock.zone, linkedDay) {
        val current = recorded?.window?.takeIf { it.shows(day, clock.zone) }?.copy(linked = null)
            ?: RecordingWindow(day, clock.zone)
        current.copy(linked = linkedDay?.takeUnless { current.includes(it, clock.zone) })
    }
    val waitingForItem = linkedDay != null && recorded?.window?.includes(linkedDay, clock.zone) == false
    val (loadFailed, retryRecordings) = rememberRecordedConversations(
        app, opened, reading, resumed, window, active = !settingsOpen && mediaTarget == null && detail == null && conversation.isEmpty() &&
            (search == null || recorded == null || waitingForItem),
    )
    val rows = recorded?.rows ?: selectedItem?.searchRows
    val localDays = remember(rows, clock.zone, media, recorded?.window) {
        LocalConversationDays(rows.orEmpty(), clock.zone, media.orEmpty(), recorded?.window)
    }
    val timelineItem = remember(selectedItem, destination, timelineDays, localDays, recorded?.localRootIds) {
        selectedItem?.takeIf { it.destination == destination }?.let { selected ->
            val roots = recorded?.localRootIds ?: selected.searchRows?.flatMapTo(hashSetOf()) { row ->
                row.records.map { it.id }
            } ?: return@remember null
            localDays.entries(
                selected.day, timelineDays[selected.day], roots,
                selected.device, deviceKind(app.prefs.device),
            ).filterIsInstance<PhoneTimelineEntry.Shared>().firstOrNull { it.key == selected.key }
        }
    }
    LaunchedEffect(timelineItem, selectedItem, waitingForItem, loadFailed) {
        if (timelineItem == null && (!waitingForItem || loadFailed)) selectedItem = null
    }
    // Catch-ups follow what you are reading: today's timeline itself, not a page opened over it or another day.
    val todayShown = vault != null && !locked && !settingsOpen && detail == null && conversation.isEmpty() &&
        timelineItem == null && mediaTarget == null && search == null && day == clock.today
    val drafts = timelineDays[clock.today]?.entries.orEmpty().filter { it.item.draft }
    // This cache only contains authenticated viewer projections and is cleared on permission withdrawal.
    LaunchedEffect(mac != null, destination) {
        if (mac != null && reading.organizeSession?.destination != destination) {
            reading.organizeSession = destination?.let(::OrganizeNowSession)
        }
    }
    val organizer = reading.organizeSession?.takeIf { it.destination == destination }
    val organizeNow = rememberOrganizeNowAction(app, organizer, drafts, todayShown, view = timelineDays.isNotEmpty())
    DisposableEffect(todayShown) {
        app.sync.catchUp.todayShown = todayShown
        onDispose { app.sync.catchUp.todayShown = false }
    }
    val snackbar = remember { SnackbarHostState() }
    fun notify(text: String) { scope.launch { snackbar.showSnackbar(text) } }
    fun offerUndo(text: String, undo: suspend () -> Unit) {
        scope.launch {
            if (snackbar.showSnackbar(text, actionLabel = strings.text(R.string.undo), duration = SnackbarDuration.Long) != SnackbarResult.ActionPerformed) {
                return@launch
            }
            try {
                undo()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                snackbar.showSnackbar(strings.text(R.string.undo_failed))
            }
        }
    }
    fun settings(route: String?) {
        hubRoute = route
        settingsOpen = true
    }
    val reviewCalls = (activity as? top.jinso.tacit.MainActivity)?.callTrialOpen == true && vault != null && !locked
    LaunchedEffect(openConnection, reviewCalls) {
        if (openConnection || reviewCalls) {
            reading.media = null
            reading.detail = null
            reading.conversation = emptyList()
            reading.searchTarget = null
            reading.search = null
            askOriginal = null
            selectedItem = null
            settings(if (reviewCalls) null else SettingsRoutes.MAC)
            if (openConnection) connectionOpened()
        }
    }
    fun back() {
        when {
            mediaTarget != null -> reading.media = null
            detail != null -> reading.detail = null
            conversation.isNotEmpty() -> {
                reading.conversation = emptyList()
                reading.searchTarget = null
            }
            askOriginal != null -> askOriginal = null
            selectedItem != null -> selectedItem = null
            search != null -> reading.search = null
        }
    }
    LaunchedEffect(openAttempt) {
        try {
            vault = withContext(Dispatchers.IO) { app.vault }
            locked = false
            if (openAttempt > 0) {
                AudioController(app).ensureLocalAudioInitialized()
                app.captureState.start()
                app.resumeSummaryWorker()
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            locked = true
        } finally {
            retrying = false
        }
    }
    // A notification, task restore or permission round trip can resume directly in Settings.
    // Only the unlocked, resumed activity may restart an already requested recording.
    if (vault != null && !locked && activity is ComponentActivity) {
        val cleared by AudioRuntime.completedClears.collectAsState()
        LaunchedEffect(activity, resumed, cleared) {
            val audio = AudioController(app)
            // The clear worker and the old microphone thread can finish in either order.
            if (cleared > 0 && AudioRuntime.stopping()) audio.changes.first { !AudioRuntime.stopping() }
            activity.lifecycle.withResumed {
                if (shouldResumeRecording(activity)) runCatching { audio.resume(activity) }
            }
        }
    }
    LaunchedEffect(vault) { vault?.segmentWithdrawals?.collect { reading.withdrawSegment(it) } }
    reading.segmentSession?.let { session ->
        if (destination == session.destination) SegmentDialog(session, app) { reading.segmentSession = null }
        else if (mac != null) LaunchedEffect(session) { reading.segmentSession = null }
    }
    val hidden = vault?.segmentFences?.collectAsState()?.value.orEmpty() +
        vault?.segmentWithdrawals?.collectAsState()?.value.orEmpty() + listOfNotNull(reading.deletedDetail)
    val open = mediaTarget != null || detail != null || conversation.isNotEmpty() || timelineItem != null || askOriginal != null || search != null
    BackHandler(open) { back() }
    if (openAttempt == 0 && vault == null && !locked && waitingForFirstContent()) return@TacitTheme
    val sharedActions = if (!locked && vault != null)
        sharedEditDialogs(app, mac?.grant, mac?.conflict, timeline.invalidation, timelineDays, ::notify) else null
    Scaffold(
        snackbarHost = { SnackbarHost(snackbar) { NoticeSnackbar(it) } },
        containerColor = tacitColors.paper,
        contentWindowInsets = WindowInsets.safeDrawing,
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding)) {
            val store = vault
            // Only the page's kind and id decide the transition: a background sync that refreshes the record or
            // timeline data must never make the same page slide in again.
            val current = when {
                locked -> Page(PageKind.LOCKED)
                store == null -> Page(PageKind.LOADING)
                mediaTarget != null -> Page(PageKind.MEDIA, mediaTarget.id)
                detail != null -> Page(PageKind.RECORD, detail.id)
                conversation.isNotEmpty() -> Page(PageKind.CONVERSATION, searchTarget?.recordId)
                askOriginal != null -> Page(PageKind.ASK_ORIGINAL, askOriginal?.key, askOriginal?.destination)
                // Opened from search it is one level deeper, so it pushes in over the results and comes back to them.
                timelineItem != null -> Page(if (search != null) PageKind.SEARCH_TIMELINE else PageKind.TIMELINE, timelineItem.key, destination)
                search != null -> Page(PageKind.SEARCH)
                !settingsOpen -> Page(PageKind.HOME)
                else -> Page(PageKind.SETTINGS)
                }
            val places = rememberSaveableStateHolder()
            CompositionLocalProvider(LocalSharedActions provides sharedActions) { PageStack(current) { page ->
                // A page animating out is only a picture of where you were: it no longer takes back presses or taps.
                val active = transition.targetState == EnterExitState.Visible
                val shownMedia = rememberLatest(reading.mediaSession?.takeIf { page.kind == PageKind.MEDIA && it.target.id == page.id })
                // A page animating out keeps the data it was showing after the state has moved on.
                val shownDetail = rememberLatest(detail?.takeIf { page.kind == PageKind.RECORD && it.id == page.id })
                val shownConversation = rememberLatest(conversation.takeIf { page.kind == PageKind.CONVERSATION && it.isNotEmpty() })
                val shownTarget = rememberLatest(searchTarget?.takeIf { page.kind == PageKind.CONVERSATION && it.recordId == page.id })
                val shownAskOriginal = rememberLatest(askOriginal?.takeIf {
                    page.kind == PageKind.ASK_ORIGINAL && page.destination == it.destination && page.id == it.key
                })
                val shownSearch = rememberLatest(search?.takeIf { page.kind == PageKind.SEARCH })
                val shownItem = rememberLatest(timelineItem?.takeIf {
                    page.kind.timeline && it.key == page.id && page.destination == destination
                })
                // A page underneath keeps its place until you come back; a page you close starts from the top next time.
                val place = "${page.kind}-${page.id}"
                if (page.kind.depth > current.kind.depth) LaunchedEffect(place) { places.removeState(place) }
                places.SaveableStateProvider(place) { ActiveScope(active) { Box(Modifier.fillMaxSize().background(tacitColors.paper)) {
                    when {
                        page.kind == PageKind.LOCKED -> LockedLibrary(active, retrying) {
                            // Keep the explanation in place until the library actually opens.
                            if (!retrying) {
                                retrying = true
                                app.recentOperations.record(DiagnosticButton.RETRY)
                                openAttempt++
                            }
                        }
                        page.kind == PageKind.LOADING || store == null -> ProgressLine(delayed = openAttempt > 0)
                        page.kind == PageKind.MEDIA -> if (shownMedia != null) {
                            MediaDetail(app, shownMedia, media, ::back, ::notify,
                                select = { reading.media = it },
                                delete = { id ->
                                    reading.viewModelScope.launch {
                                        val removed = withContext(Dispatchers.IO) { runCatching { app.media.delete(id) } }
                                        val withdrawn = app.media.items.value.orEmpty().none { it.id == id }
                                        if (withdrawn && reading.media?.id == id) reading.media = null
                                        notify(strings.text(when {
                                            removed.isSuccess -> R.string.deleted
                                            withdrawn -> R.string.media_delete_pending
                                            else -> R.string.delete_retry
                                        }))
                                    }
                                })
                        }
                        shownDetail?.id in hidden || shownConversation.orEmpty().any { it.id in hidden } -> {
                            Column {
                                PageBar("", ::back) {}
                                Text(strings.text(R.string.conversation_unavailable), Modifier.padding(20.dp), color = tacitColors.muted)
                            }
                        }
                        page.kind == PageKind.RECORD -> if (shownDetail != null) RecordDetail(
                            shownDetail, store, app, onBack = ::back, notify = ::notify,
                            onOpenMedia = { reading.media = it },
                            onSelect = { reading.detail = it },
                            onDelete = { review ->
                                // A rotation may detach the page while the deletion is committing.
                                reading.viewModelScope.launch {
                                    val result = try {
                                        withContext(Dispatchers.IO) {
                                            var affected = emptySet<String>()
                                            val withdraw: (Set<String>) -> Unit = { ids ->
                                                affected = ids
                                                reading.viewModelScope.launch { reading.recordDeleted(review.id, ids) }
                                            }
                                            val deleted = if (review.source == Sources.AUDIO) {
                                                AudioController(app).deleteAudioRecord(review, withdraw).get()
                                            } else store.deleteAndNotify(review, withdraw)?.let { RecordDeletionResult(it) }
                                            // A failed cache write already clears the projection. The deletion still committed.
                                            if (affected.isNotEmpty()) runCatching { app.sync.withdrawTimelineRecords(affected) }
                                            deleted
                                        }
                                    } catch (cancelled: CancellationException) {
                                        throw cancelled
                                    } catch (_: Exception) {
                                        notify(strings.text(R.string.delete_retry))
                                        return@launch
                                    }
                                    notify(strings.text(when {
                                        result == null -> R.string.delete_record_changed
                                        result.audioProblem == AudioCleanupProblem.UNKNOWN_RANGE -> R.string.delete_record_audio_incomplete
                                        result.audioProblem != null -> R.string.delete_record_audio_retry
                                        result.count > 1 -> R.string.deleted_record_corrections
                                        else -> R.string.deleted
                                    }))
                                }
                            },
                        )
                        page.kind == PageKind.CONVERSATION -> if (shownConversation != null) {
                            val mixed = timelineItem?.remoteRoots?.isNotEmpty() == true || timelineDays.values.any { day ->
                                day.entries.any { entry ->
                                    val ids = entry.item.recordIds
                                    shownConversation.any { it.id in ids } && ids.any { it !in recorded?.localRootIds.orEmpty() }
                                }
                            }
                            ConversationDetail(shownConversation, app, store, ::back, ::notify, shownTarget,
                                reading.transcriptEdits, mixed, onOpenMedia = { reading.media = it },
                                onCut = if (destination == null) null else { selection ->
                                    if (reading.segmentSession == null) reading.segmentSession = SegmentDeleteSession(selection, destination)
                                }) { reading.detail = it }
                }
                        page.kind == PageKind.SEARCH -> if (shownSearch != null) {
                            ConversationSearchPage(shownSearch, store, app, clock, timeline.invalidation, ::back,
                                media = media, onMediaHit = { reading.media = it },
                                onHit = { records, target ->
                                    reading.searchTarget = target
                                    reading.conversation = records
                                },
                                onRemoteCitation = { viewer, evidence ->
                                    askOriginal = AskOriginalSelection(viewer, evidence)
                                },
                                timelineDays = timelineDays.takeIf { mac != null },
                                localRootIds = recorded?.localRootIds,
                                sourcesFailed = connection?.isFailure == true || loadFailed,
                                onRetrySources = {
                                    if (connection?.isFailure == true) connectionRetry++
                                    if (loadFailed) retryRecordings()
                                },
                                onOriginalHit = { askOriginal = it },
                                onTimelineHit = { key, date, searchRows ->
                                    destination?.let { selectedItem = SharedTimelineSelection(key, date, null, it, searchRows) }
                                },
                            )
                        }
                        page.kind == PageKind.ASK_ORIGINAL -> if (shownAskOriginal != null && destination == shownAskOriginal.destination) {
                            SelectedOriginalDetail(app.sync, shownAskOriginal, timeline.invalidation, ::back)
                        }
                        page.kind.timeline -> if (shownItem != null) {
                            val groupHeading = rememberLatest(selectedItem?.takeIf { it.key == page.id }?.groupHeadingKey)
                            // Once a connection or segment is withdrawn, drop its originals even during page exit.
                            if (destination != null && destination == page.destination &&
                                timelineDays.values.any { it.entries.any { segment -> "projected-${segment.key}" == page.id } }
                            ) TimelineDetails(app, shownItem, timeline.invalidation, ::back, groupHeading) { reading.conversation = it }
                        }
                        page.kind == PageKind.HOME -> AudioPage(
                            app, reading, resumed, ::notify, ::offerUndo, ::settings, { ask -> reading.search = ConversationSearchState(ask) },
                            { reading.conversation = it }, localDays, timelineDays.takeIf { recorded != null }.orEmpty(),
                            timeline.staleSync(clock.today, zone = clock.zone), clock, day,
                            { dayEpoch = it.takeUnless { it == clock.today }?.toEpochDay() },
                            { entry, date, device, groupHeading ->
                                destination?.let {
                                    selectedItem = SharedTimelineSelection(entry.key, date, device, it, groupHeadingKey = groupHeading)
                                }
                            },
                            macRemoved = mac?.status?.removed == true, health = health,
                            recordingsLoadFailed = loadFailed, retryRecordings = retryRecordings, organizeNow = organizeNow,
                        )
                else -> SettingsPage(
                    app, resumed, ::notify, ::offerUndo, hubRoute, { hubRoute = it }, { settingsOpen = false; hubRoute = null },
                    health, mac?.status, { healthRefresh++ },
                )
            }
                    if (!active) Box(Modifier.matchParentSize().pointerInput(Unit) {
                        awaitPointerEventScope {
                            while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
                        }
                    })
                } } }
            } }
        }
    }
}

@Composable
private fun LockedLibrary(active: Boolean, retrying: Boolean, retry: () -> Unit) {
    val strings = uiStrings()
    val pressure by animateFloatAsState(
        if (retrying && !LocalReduceMotion.current) .96f else 1f, Motion.quick(), label = "retry",
    )
    Box(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 28.dp, vertical = 24.dp),
        contentAlignment = BiasAlignment(0f, -.18f),
    ) {
        Column(Modifier.widthIn(max = 352.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Box(Modifier.size(60.dp).background(tacitColors.accentContainer, CircleShape),
                contentAlignment = Alignment.Center) {
                Icon(PhIcons.Lock, null, Modifier.size(28.dp), tint = tacitColors.accent)
            }
            Spacer(Modifier.height(20.dp))
            Text(strings.text(R.string.vault_locked), Modifier.semantics { heading() },
                style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
            Spacer(Modifier.height(10.dp))
            Text(strings.text(R.string.vault_locked_hint), color = tacitColors.muted,
                style = MaterialTheme.typography.bodyMedium.copy(lineBreak = LineBreak.Heading),
                textAlign = TextAlign.Center)
            Spacer(Modifier.height(24.dp))
            // Keep the same fill during a short read and while fading to the timeline.
            Button(
                onClick = retry, enabled = active && !retrying, shape = MaterialTheme.shapes.small,
                modifier = Modifier.sizeIn(minWidth = 136.dp, minHeight = 48.dp)
                    .graphicsLayer { scaleX = pressure; scaleY = pressure },
                colors = ButtonDefaults.buttonColors(
                    containerColor = tacitColors.accent, contentColor = tacitColors.onAccent,
                    disabledContainerColor = tacitColors.accent, disabledContentColor = tacitColors.onAccent,
                ),
            ) { Text(strings.text(R.string.retry), textAlign = TextAlign.Center) }
            // Reserve space so a slow retry doesn't move the button underneath the finger.
            Box(Modifier.width(112.dp).height(20.dp), contentAlignment = Alignment.BottomCenter) {
                if (retrying) ProgressLine()
            }
        }
    }
}

@Composable
private fun NoticeSnackbar(data: SnackbarData) {
    // The standard multiline snackbar places its first baseline at 30 dp.
    // Taller text needs natural top padding to keep the first line inside the surface.
    val style = MaterialTheme.typography.bodyMedium
    if (data.visuals.actionLabel != null || data.visuals.withDismissAction ||
        with(LocalDensity.current) { style.lineHeight.toDp() <= 30.dp }) {
        Snackbar(data)
        return
    }
    Surface(
        Modifier.padding(12.dp).widthIn(max = 600.dp).fillMaxWidth(),
        shape = MaterialTheme.shapes.extraSmall,
        color = MaterialTheme.colorScheme.inverseSurface,
        contentColor = MaterialTheme.colorScheme.inverseOnSurface,
        shadowElevation = 6.dp,
    ) {
        Text(data.visuals.message, Modifier.verticalScroll(rememberScrollState()).padding(16.dp, 12.dp), style = style)
    }
}

// Keep the platform starting window until there is something to draw. A slow open
// releases it at the usual loading threshold. A failed open and retries never wait.
@Composable
internal fun waitingForFirstContent(): Boolean {
    val view = LocalView.current
    var waiting by remember { mutableStateOf(true) }
    if (waiting) {
        DisposableEffect(view) {
            // The timeout must keep running even if Compose's frame clock is paused.
            val listener = ViewTreeObserver.OnPreDrawListener { !waiting }
            val timeout = Runnable { waiting = false }
            view.viewTreeObserver.addOnPreDrawListener(listener)
            view.postDelayed(timeout, Motion.LOADING_DELAY_MS)
            onDispose {
                view.removeCallbacks(timeout)
                view.viewTreeObserver.removeOnPreDrawListener(listener)
                view.invalidate()
            }
        }
    }
    return waiting
}

/** Depth orders the pages: going to a deeper one pushes in, going to a shallower one comes back. */
internal enum class PageKind(val depth: Int) {
    LOCKED(0), LOADING(0), HOME(0), SETTINGS(1), SEARCH(1), TIMELINE(1), SEARCH_TIMELINE(2), ASK_ORIGINAL(2),
    MEDIA(2), CONVERSATION(2), RECORD(3);

    val timeline get() = this == TIMELINE || this == SEARCH_TIMELINE
}

internal data class Page(val kind: PageKind, val id: String? = null, val destination: SyncDestination? = null)

private data class SharedTimelineSelection(
    val key: String, val day: LocalDate, val device: String?, val destination: SyncDestination,
    val searchRows: List<AudioConversationRow>? = null, val groupHeadingKey: String? = null,
)

private data class ConnectionSummary(
    val status: MacStatus, val destination: SyncDestination?, val grant: SharedGrant?, val conflict: SharedWrite?,
)

@Composable
private fun rememberConnection(app: TacitApp, vault: Vault?, resumed: Int, retry: Int) =
    produceState<Result<ConnectionSummary>?>(null, vault, resumed, retry) {
        if (vault != null) merge(vault.changes, vault.syncChanges).collect {
            value = readLibraryValue {
                val status = app.sync.status(includeReasons = false)
                withContext(Dispatchers.IO) {
                    val connection = vault.syncConnection()
                    val grant = connection.sharedGrant()
                    val conflict = if (grant == null) null else vault.pendingSharedWrites(blocked = true, limit = 1).firstOrNull()
                    ConnectionSummary(status, connection.liveDestination(), grant, conflict)
                }
            }
        }
    }
