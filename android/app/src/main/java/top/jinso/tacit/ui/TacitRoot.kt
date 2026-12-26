package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.R
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.merge

import android.view.ViewTreeObserver
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.ExperimentalSharedTransitionApi
import androidx.compose.animation.SharedTransitionLayout
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.withResumed
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.audio.AudioController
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

@OptIn(ExperimentalSharedTransitionApi::class)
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
    var vault by remember { mutableStateOf<Vault?>(null) }
    var locked by remember { mutableStateOf(false) }
    var openAttempt by remember { mutableIntStateOf(0) }
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    var hubRoute by rememberSaveable { mutableStateOf<String?>(null) }
    var healthRefresh by remember { mutableIntStateOf(0) }
    val health = rememberCollectionHealth(app, resumed, healthRefresh)
    val mac by rememberConnection(app, vault, resumed)
    val detail = reading.detail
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
    val (loadFailed, retryRecordings) = rememberRecordedConversations(
        app, vault, reading, resumed, active = !settingsOpen && detail == null && conversation.isEmpty() && search == null,
    )
    val recorded = reading.recorded
    val localDays = remember(recorded?.rows, clock.zone) { LocalConversationDays(recorded?.rows.orEmpty(), clock.zone) }
    val timelineItem = remember(selectedItem, destination, timelineDays, localDays, recorded?.localRootIds) {
        if (recorded == null) return@remember null
        selectedItem?.takeIf { it.destination == destination }?.let { selected ->
            localDays.entries(
                selected.day, timelineDays[selected.day], recorded.localRootIds,
                selected.device, deviceKind(app.prefs.device),
            ).filterIsInstance<PhoneTimelineEntry.Shared>().firstOrNull { it.key == selected.key }
        }
    }
    LaunchedEffect(timelineItem) { if (timelineItem == null) selectedItem = null }
    // Catch-ups follow what you are reading: today's timeline itself, not a page opened over it or another day.
    val todayShown = vault != null && !locked && !settingsOpen && detail == null && conversation.isEmpty() &&
        timelineItem == null && search == null && day == clock.today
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
            detail != null -> reading.detail = null
            conversation.isNotEmpty() -> {
                reading.conversation = emptyList()
                reading.searchTarget = null
            }
            askOriginal != null -> askOriginal = null
            timelineItem != null -> selectedItem = null
            search != null -> reading.search = null
        }
    }
    LaunchedEffect(openAttempt) {
        try {
            vault = withContext(Dispatchers.IO) { app.vault }
            if (openAttempt > 0) app.resumeSummaryWorker()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            locked = true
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
    val hidden = vault?.segmentFences?.collectAsState()?.value.orEmpty() + vault?.segmentWithdrawals?.collectAsState()?.value.orEmpty()
    val open = detail != null || conversation.isNotEmpty() || timelineItem != null || askOriginal != null || search != null
    BackHandler(open) { back() }
    if (openAttempt == 0 && vault == null && !locked && waitingForFirstContent()) return@TacitTheme
    val sharedActions = if (!locked && vault != null)
        sharedEditDialogs(app, mac?.grant, mac?.conflict, timeline.invalidation, timelineDays, ::notify) else null
    Scaffold(
        snackbarHost = { SnackbarHost(snackbar) },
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
                detail != null -> Page(PageKind.RECORD, detail.id)
                conversation.isNotEmpty() -> Page(PageKind.CONVERSATION, searchTarget?.recordId)
                askOriginal != null -> Page(PageKind.ASK_ORIGINAL, askOriginal?.key, askOriginal?.destination)
                // Opened from search it is one level deeper, so it pushes in over the results and comes back to them.
                timelineItem != null -> Page(if (search != null) PageKind.SEARCH_TIMELINE else PageKind.TIMELINE, timelineItem.key, destination)
                search != null -> Page(PageKind.SEARCH)
                !settingsOpen -> Page(PageKind.HOME)
                else -> Page(PageKind.SETTINGS)
                }
            val reduceMotion = LocalReduceMotion.current
            val places = rememberSaveableStateHolder()
            SharedTransitionLayout { CompositionLocalProvider(LocalPageTransitions provides this, LocalSharedActions provides sharedActions) { AnimatedContent(
                current,
                transitionSpec = { pageTransform(initialState.kind.depth, targetState.kind.depth, reduceMotion) },
                label = "page",
            ) { page -> CompositionLocalProvider(LocalPageVisibility provides this) {
                // A page animating out is only a picture of where you were: it no longer takes back presses or taps.
                val active = transition.targetState == EnterExitState.Visible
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
                        page.kind == PageKind.LOCKED -> EmptyState(
                            strings.text(R.string.vault_locked), strings.text(R.string.vault_locked_hint),
                        ) {
                            TonalButton(strings.text(R.string.retry), {
                                app.recentOperations.record(DiagnosticButton.RETRY)
                                locked = false
                                openAttempt++
                            }, enabled = active)
                        }
                        page.kind == PageKind.LOADING || store == null -> ProgressLine(delayed = openAttempt > 0)
                        shownDetail?.id in hidden || shownConversation.orEmpty().any { it.id in hidden } -> {
                            Column {
                                PageBar("", ::back) {}
                                Text(strings.text(R.string.conversation_unavailable), Modifier.padding(20.dp), color = tacitColors.muted)
                            }
                        }
                        page.kind == PageKind.RECORD -> if (shownDetail != null) RecordDetail(
                            shownDetail, store, app, onBack = ::back, notify = ::notify,
                    onSelect = { reading.detail = it },
                    onDelete = { record ->
                        scope.launch {
                            try {
                                val deletedCount = withContext(Dispatchers.IO) {
                                    if (record.source == Sources.AUDIO) AudioController(app).deleteRecordAudio(record.id).get()
                                    val deleted = setOf(record.id) + store.corrections(record.id).map { it.id }
                                    store.delete(record.id)
                                    app.sync.withdrawTimelineRecords(deleted)
                                    deleted.size
                                }
                                reading.conversation = reading.conversation.filterNot { it.id == record.id }
                                if (reading.conversation.isEmpty()) reading.searchTarget = null
                                reading.detail = null
                                notify(if (deletedCount > 1) strings.text(R.string.deleted_record_corrections) else strings.text(R.string.deleted))
                            } catch (_: Exception) { notify(strings.text(R.string.delete_retry)) }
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
                                reading.transcriptEdits, mixed, onCut = if (destination == null) null else { selection ->
                                    if (reading.segmentSession == null) reading.segmentSession = SegmentDeleteSession(selection, destination)
                                }) { reading.detail = it }
                }
                        page.kind == PageKind.SEARCH -> if (shownSearch != null) {
                            ConversationSearchPage(shownSearch, store, app, clock, timeline.invalidation, ::back,
                                onHit = { records, target ->
                                    reading.searchTarget = target
                                    reading.conversation = records
                                },
                                onRemoteCitation = { viewer, evidence ->
                                    askOriginal = AskOriginalSelection(viewer, evidence)
                                },
                                timelineDays = timelineDays.takeIf { recorded != null }.orEmpty(),
                                localRootIds = recorded?.localRootIds.orEmpty(),
                                onOriginalHit = { askOriginal = it },
                                onTimelineHit = { key, date ->
                                    destination?.let { selectedItem = SharedTimelineSelection(key, date, null, it) }
                                },
                            )
                        }
                        page.kind == PageKind.ASK_ORIGINAL -> if (shownAskOriginal != null && destination == shownAskOriginal.destination) {
                            SelectedOriginalDetail(app.sync, shownAskOriginal, timeline.invalidation, ::back)
                        }
                        page.kind.timeline -> if (shownItem != null) {
                            // Once a connection or segment is withdrawn, drop its originals even during page exit.
                            if (destination != null && destination == page.destination &&
                                timelineDays.values.any { it.entries.any { segment -> "projected-${segment.key}" == page.id } }
                            ) TimelineDetails(app, shownItem, timeline.invalidation, ::back) { reading.conversation = it }
                        }
                        page.kind == PageKind.HOME -> AudioPage(
                            app, reading, resumed, ::notify, ::offerUndo, ::settings, { reading.search = ConversationSearchState() },
                            { reading.conversation = it }, localDays, timelineDays.takeIf { recorded != null }.orEmpty(),
                            timeline.staleSync(clock.today, zone = clock.zone), clock, day,
                            { dayEpoch = it.takeUnless { it == clock.today }?.toEpochDay() },
                            { entry, date, device ->
                                destination?.let { selectedItem = SharedTimelineSelection(entry.key, date, device, it) }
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
            } } } }
        }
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
private enum class PageKind(val depth: Int) {
    LOCKED(0), LOADING(0), HOME(0), SETTINGS(1), SEARCH(1), TIMELINE(1), SEARCH_TIMELINE(2), ASK_ORIGINAL(2), CONVERSATION(2), RECORD(3);

    val timeline get() = this == TIMELINE || this == SEARCH_TIMELINE
}

private data class Page(val kind: PageKind, val id: String? = null, val destination: SyncDestination? = null)

private data class SharedTimelineSelection(
    val key: String, val day: LocalDate, val device: String?, val destination: SyncDestination,
)

private data class ConnectionSummary(
    val status: MacStatus, val destination: SyncDestination?, val grant: SharedGrant?, val conflict: SharedWrite?,
)

@Composable
private fun rememberConnection(app: TacitApp, vault: Vault?, resumed: Int) =
    produceState<ConnectionSummary?>(null, vault, resumed) {
        if (vault != null) merge(vault.changes, vault.syncChanges).collect {
            try {
                val status = app.sync.status(includeReasons = false)
                value = withContext(Dispatchers.IO) {
                    val connection = vault.syncConnection()
                    val grant = connection.sharedGrant()
                    val conflict = if (grant == null) null else vault.pendingSharedWrites(blocked = true, limit = 1).firstOrNull()
                    ConnectionSummary(status, connection.liveDestination(), grant, conflict)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                value = null
            }
        }
    }
