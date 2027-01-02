package top.jinso.tacit.ui

import top.jinso.tacit.ui.components.PhIcons
import top.jinso.tacit.ui.components.PageBar
import top.jinso.tacit.ui.components.SearchField
import top.jinso.tacit.ui.components.searchFieldHeight

import top.jinso.tacit.data.DiagnosticButton
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.TacitApp
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.ask.AskReply
import top.jinso.tacit.ask.AskScope
import top.jinso.tacit.ask.AskSession
import top.jinso.tacit.ask.askViewer
import top.jinso.tacit.ask.showAskButton
import top.jinso.tacit.ask.validAskQuestion
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.media.MediaItem
import top.jinso.tacit.media.MEDIA_SOURCE
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.summary.SummaryFailure
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.components.ReadRetryRow
import java.time.ZoneId
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.SyncCoordinator
import top.jinso.tacit.ui.components.TextAction
import java.time.LocalDate

// A request can fall back to the phone or finish after a network change. Describe the route that actually answered.
internal fun askScopeText(viewer: SyncDestination?, answeredBy: AskScope? = null): Int = when (answeredBy) {
    is AskScope.Computer -> R.string.ask_computer_scope
    AskScope.Phone -> R.string.ask_phone_scope
    null -> if (viewer != null) R.string.search_ask_computer else R.string.search_ask_phone
}

internal fun searchHistoryPending(reader: SyncDestination?, pendingHistory: String?) =
    reader != null && pendingHistory == "${reader.hub}:${reader.device}"

internal fun emptySearchText(reader: SyncDestination?, pendingHistory: String?, upToDate: Boolean): Int? = when {
    searchHistoryPending(reader, pendingHistory) -> R.string.search_history_incomplete
    // The last page may contain the first match. Check it before announcing a definitive miss.
    reader != null && !upToDate -> null
    else -> R.string.search_no_results
}

// A historical day can arrive after all the original text, or vice versa.
private data class TimelineSearchInput(val days: Map<LocalDate, LocalTimelineDay>, val revision: Long)

internal class ConversationSearchState(val fromAsk: Boolean = false) {
    val list = LazyListState()
    var query by mutableStateOf("")
    var focusedOnce = false
    var result by mutableStateOf<ConversationSearchResult?>(null)
    var withdrawals by mutableIntStateOf(0)
        private set
    val ask = ConversationAskState()

    fun withdraw(ids: Set<String>) {
        if (ids.isEmpty()) return
        // Invalidate an in-flight first read too, before a visible result exists.
        withdrawals++
        if (ask.reply?.evidence?.any { it.recordId in ids || it.versionId in ids ||
                it.statisticInputs?.any { input -> input.recordId in ids || input.versionId in ids } == true } == true) {
            ask.clear()
        }
        val previous = result ?: return
        // Titles, counts and the detail payload can come from any member, not just the first match.
        val days = previous.days.mapNotNull { day ->
            val kept = day.hits.mapNotNull { hit ->
                when {
                    hit.conversation.records.any { it.id in ids } -> null
                    hit.titleSources.any { it in ids } -> hit.copy(title = "", titleSources = emptyList())
                    else -> hit
                }
            }
            if (kept.isEmpty()) null else day.copy(hits = kept)
        }
        if (days != previous.days) {
            result = previous.copy(revision = null, days = days)
        }
    }

    fun finish(phrase: String, revision: ConversationSearchRevision, zone: ZoneId, hits: List<ConversationSearchDay>?) {
        if (query.trim() != phrase) return
        // Take only the surviving rows, even if a withdrawal arrived while the read was running.
        val kept = result?.takeIf { it.phrase == phrase && it.zone == zone }?.days.orEmpty()
        result = ConversationSearchResult(phrase, revision, zone, hits ?: kept, failed = hits == null)
    }
}

/** Who the last question could reach and how its days are read. An answer does not outlive a change of either. */
internal data class AskAccess(val destination: SyncDestination?, val invalidation: Long, val zone: ZoneId)

/**
 * The question being asked and its answer. It lives beside the query because opening a citation removes the search page:
 * checking a source must lead back to the answer it came from. Leaving search drops both.
 */
internal class ConversationAskState {
    val session = AskSession()
    var access: AskAccess? = null
    var job by mutableStateOf<Job?>(null)
    var reply by mutableStateOf<AskReply?>(null)
    var error by mutableStateOf<String?>(null)
    var scope by mutableStateOf<AskScope?>(null)
    var followUp by mutableStateOf(false)

    fun clear() {
        job?.cancel()
        job = null
        reply = null
        error = null
        scope = null
        followUp = false
        session.clear()
    }
}

internal data class ConversationSearchRevision(val vault: Long, val audio: Long)

internal data class ConversationSearchResult(
    val phrase: String, val revision: ConversationSearchRevision?, val zone: ZoneId,
    val days: List<ConversationSearchDay>, val failed: Boolean = false,
)

@Composable
internal fun ConversationSearchPage(
    state: ConversationSearchState, vault: Vault, app: TacitApp, clock: TimelineClock,
    invalidation: Long, onBack: () -> Unit,
    onHit: (List<HistoryRecord>, ConversationSearchTarget) -> Unit,
    onRemoteCitation: (SyncDestination, AskEvidence) -> Unit,
    timelineDays: Map<LocalDate, LocalTimelineDay>? = emptyMap(),
    localRootIds: Set<String>? = emptySet(),
    sourcesFailed: Boolean = false, onRetrySources: () -> Unit = {},
    onTimelineHit: (String, LocalDate, List<AudioConversationRow>?) -> Unit = { _, _, _ -> },
    onOriginalHit: (SearchOriginalSelection) -> Unit = {},
    sync: SyncCoordinator = app.sync,
    media: List<MediaItem>? = emptyList(), onMediaHit: (MediaTarget) -> Unit = {},
) {
    val strings = uiStrings()
    val format = uiFormat()
    val active = LocalContentActive.current
    val audio = remember(app) { AudioController(app) }
    val vaultVersion by vault.changes.collectAsState()
    val audioVersion by audio.changes.collectAsState()
    val revision = ConversationSearchRevision(vaultVersion, audioVersion)
    val zone = clock.zone
    val phrase = state.query.trim()
    val network = rememberAskNetwork(app, active)
    val syncVersion by vault.syncChanges.collectAsState()
    var retry by remember { mutableIntStateOf(0) }
    var modelRetry by remember { mutableIntStateOf(0) }
    val connection by rememberLibraryRead(vault, syncVersion, retry) { vault.syncConnection().askViewer() }
    val reader = connection?.getOrNull()
    val model by rememberLibraryRead(vault, revision.vault, modelRetry) {
        vault.summaryModel().configuredAskModel() != null
    }
    val pairedViewer = reader?.takeIf { network != null }
    var computerUnavailable by remember(pairedViewer, network, syncVersion) { mutableStateOf(false) }
    val viewer = pairedViewer?.takeUnless { computerUnavailable }
    val canAsk = showAskButton(viewer, model?.getOrNull() == true)
    val scope = rememberCoroutineScope()
    val ask = state.ask
    // Nobody is waiting for an unfinished answer once the page is left.
    DisposableEffect(active) { onDispose { if (ask.job != null) ask.clear() } }
    LaunchedEffect(connection, invalidation, zone) {
        if (connection == null) return@LaunchedEffect
        val access = AskAccess(reader, invalidation, zone)
        val previous = ask.access
        ask.access = access
        when {
            previous == null || previous == access -> Unit
            previous.zone != zone || ask.scope is AskScope.Computer -> ask.clear()
            else -> ask.session.clearComputerHistory()
        }
    }
    LaunchedEffect(vaultVersion) {
        val evidence = ask.reply?.evidence
        if (ask.scope == AskScope.Phone && !evidence.isNullOrEmpty() &&
            !withContext(Dispatchers.IO) { vault.hasAskVersions(evidence) } && ask.reply?.evidence == evidence) {
            ask.clear()
        }
    }
    // Results stay on screen while new recordings arrive; a quieter refresh replaces them in place.
    val visible = state.result?.takeIf { it.phrase == phrase && it.zone == zone }
    val withdrawals = state.withdrawals
    var index by remember(vault, audio, revision, withdrawals) { mutableStateOf<PhoneConversationSearch?>(null) }
    val invalidated = visible != null && visible.revision == null
    LaunchedEffect(active, phrase, revision, zone, retry, withdrawals, ask.job != null, ask.reply != null, ask.error != null) {
        val needRows = localRootIds == null && index == null
        if (!active || phrase.isEmpty() || (visible?.revision == revision && !visible.failed && !needRows) ||
            ask.job != null || ask.reply != null || ask.error != null) return@LaunchedEffect
        if (!invalidated && visible?.failed != true) delay(if (visible == null || needRows) 240 else 2_000)
        val hits = try {
            val data = index ?: withContext(Dispatchers.IO) { loadPhoneConversationSearch(vault, audio) }.also { index = it }
            withContext(Dispatchers.Default) { data.find(phrase, zone) { ensureActive() } }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        if (vault.changes.value == revision.vault && audio.changes.value == revision.audio && state.withdrawals == withdrawals) {
            state.finish(phrase, revision, zone, hits)
        }
    }
    // Stay offline even while a computer is reachable. A withdrawal must clear the old words immediately.
    val originalRevision by sync.originalRevision.collectAsState()
    val withdrawal by sync.originalWithdrawal.collectAsState()
    // On a cold start the phone rows and the saved projection can finish in either order.
    // Wait for the bound snapshot to reach the caller before treating a title search as complete.
    val saved by key(reader) {
        rememberLibraryRead(sync, retry) {
            if (reader != null) sync.loadSavedTimeline()
            sync.timelineSnapshots.value.invalidation
        }
    }
    val hasShared = reader != null || !timelineDays.isNullOrEmpty()
    // Search has read all local identities itself even when the home audio list is still loading.
    val roots = index?.versions?.keys ?: localRootIds
    val ready = roots != null && timelineDays != null &&
        (reader == null || saved?.getOrNull()?.let { it <= invalidation } == true)
    val latest by rememberUpdatedState(TimelineSearchInput(timelineDays.orEmpty(), originalRevision))
    var shared by remember(phrase, zone, roots, invalidation, reader, withdrawal) {
        mutableStateOf<List<TimelineSearchHit>?>(null)
    }
    var emptyAt by remember(phrase, invalidation, reader, withdrawal) { mutableStateOf<TimelineSearchInput?>(null) }
    var searchFailed by remember(phrase, reader, retry) { mutableStateOf(false) }
    val asking = ask.job != null || ask.reply != null || ask.error != null
    val mediaError by app.media.failed.collectAsState()
    var imports by remember(phrase, media) { mutableStateOf<List<MediaHit>?>(null) }
    LaunchedEffect(active, asking, phrase, media) {
        if (!active || asking || phrase.isEmpty() || media.isNullOrEmpty()) return@LaunchedEffect
        if (visible == null) delay(240)
        imports = withContext(Dispatchers.Default) { findMedia(media, phrase) { ensureActive() } }
    }
    LaunchedEffect(active, asking, phrase, zone, roots, invalidation, reader, withdrawal, retry, hasShared, ready) {
        if (!active || asking || phrase.isEmpty() || !hasShared || !ready) return@LaunchedEffect
        if (visible == null) delay(240)
        // New pages in a background download keep the last good results visible. Withdrawals clear them immediately.
        snapshotFlow { latest }.conflate().collect { input ->
            fun changed() = input != latest
            suspend fun hits(matches: Map<String, OriginalMatch>) = withContext(Dispatchers.Default) {
                findTimelineSegments(input.days, roots, phrase, matches, zone)
            }
            try {
                val matches = if (reader == null) emptyMap() else sync.searchTimelineOriginals(
                    reader, phrase, roots, more = { page: Map<String, OriginalMatch> ->
                        val results = hits(page).take(page.size)
                        withContext(Dispatchers.Main.immediate) {
                            shared = results
                            searchFailed = false
                            // Suspend between pages, holding neither the cache monitor nor the vault.
                            snapshotFlow {
                                val lastBlock = state.list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1
                                changed() || (lastBlock + 1) * READER_WINDOW - 1 >= results.size - 8
                            }.first { it }
                            !changed()
                        }
                    },
                ) { it.matchingQuote(phrase) }
                if (changed()) return@collect
                val results = hits(matches)
                if (!changed()) {
                    emptyAt = input.takeIf { results.isEmpty() }
                    shared = results
                    searchFailed = false
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // The user's own recordings and synced timeline titles still work if the text index fails.
                shared = hits(emptyMap())
                searchFailed = true
            }
        }
    }
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(active) {
        if (active && !state.focusedOnce) {
            state.focusedOnce = true
            focus.requestFocus()
            keyboard?.show()
        }
    }
    fun modelError(reply: AskReply): String {
        val until = reply.until?.let { format.dateAndClock(it.toEpochMilli()) }
        val error = reply.error?.substringBefore(':')
        return when (error) {
            "budget" -> strings.text(R.string.ask_budget)
            "content_refused" -> strings.text(R.string.model_error_refused)
            "auth", "invalid_key" -> strings.text(R.string.model_error_auth)
            "config", "not_configured" -> strings.text(R.string.model_error_config)
            "network", "quota", "rate_limited" ->
                if (until != null) strings.text(R.string.ask_paused, until) else strings.text(R.string.ask_failed)
            else -> strings.text(R.string.ask_failed)
        }
    }
    fun submitAsk() {
        if (!active || !canAsk || ask.job != null || !validAskQuestion(phrase)) return
        keyboard?.hide()
        if (!ask.followUp) ask.session.clear()
        ask.followUp = false
        ask.reply = null
        ask.error = null
        val computer = viewer?.let(AskScope::Computer)
        val computerHistory = computer?.let(ask.session::history).orEmpty()
        val phoneHistory = ask.session.phoneHistory()
        val task = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val remote = computer?.let { sync.askComputerIfReachable(it.destination, phrase, computerHistory, format.lang, zone) }
                val route = if (remote != null) checkNotNull(computer) else AskScope.Phone
                val reply = remote ?: run {
                    if (computer != null) computerUnavailable = true
                    val history = withContext(Dispatchers.IO) { phoneHistory.filter { vault.hasAskVersions(it.evidence) }.map { it.turn } }
                    askPhoneConversations(vault, audio, phrase, history, format.lang, clock.now.atZone(zone))
                }
                when {
                    reply == null -> ask.error = strings.text(R.string.ask_computer_unavailable)
                    reply.error != null -> ask.error = modelError(reply)
                    else -> {
                        ask.scope = route
                        ask.reply = reply
                        ask.session.remember(route, phrase, reply)
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: SummaryFailure) {
                ask.error = error.error.reason(strings)
            } catch (_: Exception) {
                ask.error = strings.text(R.string.ask_failed)
            } finally {
                if (ask.job == currentCoroutineContext()[Job]) ask.job = null
            }
        }
        ask.job = task
        task.start()
    }
    fun openCitation(evidence: AskEvidence) {
        if (!active) return
        when (val source = ask.scope) {
            is AskScope.Computer -> onRemoteCitation(source.destination, evidence)
            AskScope.Phone -> scope.launch {
                val answer = ask.reply
                try {
                    val hit = withContext(Dispatchers.IO) {
                        val data = loadPhoneConversationSearch(vault, audio)
                        val row = data.rows.find { !it.private && it.records.any { record -> record.id == evidence.recordId } }
                            ?: return@withContext null
                        val version = vault.latestCorrection(evidence.recordId) ?: vault.get(evidence.recordId)
                            ?: return@withContext null
                        val target = evidence.phoneTarget(version) ?: return@withContext null
                        if (vault.hasAskVersions(listOf(evidence))) row.records to target else null
                    }
                    if (ask.reply !== answer) return@launch
                    if (hit != null && ask.scope == AskScope.Phone) {
                        onHit(hit.first, hit.second)
                    } else {
                        ask.clear()
                        ask.error = strings.text(R.string.originals_empty)
                    }
                } catch (error: CancellationException) {
                    throw error
                } catch (_: Exception) {
                    if (ask.reply === answer) ask.error = strings.text(R.string.originals_unavailable)
                }
            }
            null -> Unit
        }
    }
    Column(Modifier.fillMaxSize().imePadding()) {
        ConversationSearchInput(state.query, onChange = {
            if (state.query.trim() != it.trim()) {
                if (!ask.followUp) ask.clear()
                state.result = null
                state.list.requestScrollToItem(0)
            }
            state.query = it
        }, modifier = Modifier.focusRequester(focus), canAsk = canAsk,
            canSubmit = ask.job == null && validAskQuestion(phrase), onAsk = ::submitAsk,
            onBack = { keyboard?.hide(); onBack() }, onSearch = { keyboard?.hide() },
            fromAsk = state.fromAsk, onComputer = viewer != null,
            placeholder = strings.text(
                when {
                    state.fromAsk -> R.string.ask_prompt
                    !media.isNullOrEmpty() -> if (hasShared) R.string.media_search_all else R.string.media_search_phone
                    !hasShared -> R.string.search_records
                    else -> R.string.search_phone_and_timeline
                },
            ),
        )
        if (state.fromAsk && !canAsk && !asking && phrase.isEmpty() && model?.isFailure != true) {
            Caption(strings.text(R.string.ask_local_search), Modifier.padding(horizontal = MobileLayout.gutter.dp))
        }
        if (asking) {
            AskPanel(ask.job != null, ask.reply, ask.error, canAsk, askScopeText(viewer, ask.scope), onCancel = ask::clear, onFollowUp = {
                ask.reply = null
                ask.error = null
                ask.followUp = true
                state.query = ""
                focus.requestFocus()
                keyboard?.show()
            }, onCite = ::openCitation)
            return@Column
        }
        if (model?.isFailure == true && phrase.isNotEmpty()) {
            ReadRetryRow(strings.text(R.string.summary_settings_unavailable), {
                app.recentOperations.record(DiagnosticButton.RETRY)
                modelRetry++
            }, Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
        }
        val days = visible?.days.orEmpty()
        val timelineHits = shared.takeIf { timelineDays != null }.orEmpty()
        val failed = phrase.isNotEmpty() && (visible?.failed == true || searchFailed || mediaError ||
            connection?.isFailure == true || saved?.isFailure == true ||
            (hasShared && (roots == null || timelineDays == null) && sourcesFailed))
        if (failed) {
            ReadRetryRow(strings.text(R.string.operation_failed), {
                app.recentOperations.record(DiagnosticButton.RETRY)
                if (sourcesFailed) onRetrySources()
                if (mediaError) scope.launch(Dispatchers.IO) { app.media.load() }
                retry++
            },
                Modifier.padding(horizontal = 20.dp, vertical = 24.dp))
        }
        val pending by sync.pendingHistory.collectAsState()
        val mediaHits = imports.orEmpty()
        if (days.isEmpty() && timelineHits.isEmpty() && mediaHits.isEmpty()) {
            if (media == null || (media.isNotEmpty() && imports == null)) return@Column
            if (failed || visible?.revision != revision || connection == null || (hasShared && (!ready || shared == null))) return@Column
            EmptySearchResults(reader, pending, emptyAt == latest,
                if (canAsk) askScopeText(viewer) else null, validAskQuestion(phrase), ::submitAsk)
        } else {
            val partial = !failed && searchHistoryPending(reader, pending)
            val blocks = remember(days, timelineHits, mediaHits, zone, partial) {
                searchRows(days, timelineHits, mediaHits, zone, partial).chunked(READER_WINDOW)
            }
            val open: (ResultItem) -> Unit = { result ->
                if (active && state.query.trim() == phrase) {
                    keyboard?.hide()
                    when (result) {
                        ResultItem.Partial -> Unit
                        is ResultItem.Media -> onMediaHit(result.hit.target)
                        is ResultItem.Recording -> onHit(result.hit.conversation.records, result.hit.target)
                        is ResultItem.Timeline -> {
                            val hit = result.hit
                            val original = hit.original
                            if (original == null) onTimelineHit(hit.entryKey, hit.date, index?.rows?.takeIf { localRootIds == null })
                            else if (reader != null) onOriginalHit(SearchOriginalSelection(reader, original.id, phrase))
                        }
                    }
                }
            }
            // Use the same host list for pagination, restored scroll position
            // and accessibility. The reader cannot send an open-record command.
            LazyColumn(state = state.list, contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 32.dp)) {
                items(blocks.size, key = { blocks[it].first().id }) { position ->
                    val block = blocks[position]
                    // Only pay for clocks, source names, snippets and spoken
                    // labels when the native list actually requests this block.
                    val rows = remember(block, format, strings, zone, clock.today) {
                        block.map { it.row(format, strings, zone, clock.today) }
                    }
                    ReaderBlock(rows) { offset, height ->
                        val item = block[offset]
                        val row = rows[offset]
                        key(item.id) {
                            if (height != null) {
                                val area = Modifier.fillMaxWidth().height(height)
                                when (row.kind) {
                                    "note" -> Spacer(area.semantics { text = AnnotatedString(row.text) })
                                    else -> Spacer(area.clickable(role = Role.Button) { open(item) }
                                        .semantics { contentDescription = row.label.orEmpty() })
                                }
                            } else when (row.kind) {
                                "note" -> Caption(row.text, Modifier.padding(top = 12.dp))
                                else -> SearchResult(row) { open(item) }
                            }
                        }
                    }
                }
            }
        }
    }
}

private sealed class ResultItem(val id: String, val time: Long = 0L) {
    private fun otherYear(zone: ZoneId, today: LocalDate) =
        java.time.Instant.ofEpochMilli(time).atZone(zone).year != today.year

    data object Partial : ResultItem("history")
    class Recording(val hit: ConversationSearchHit) : ResultItem("conversation-${hit.conversation.key}", hit.conversation.start)
    class Timeline(val hit: TimelineSearchHit) : ResultItem(hit.resultKey, hit.start.toEpochMilli())
    class Media(val hit: MediaHit) : ResultItem("media-${hit.item.batch.groupId}", hit.item.batch.savedAt)

    fun row(format: UiFormat, strings: UiStrings, zone: ZoneId, today: LocalDate): ReaderRow = when (this) {
        Partial -> ReaderRow("note", strings.text(R.string.search_history_partial))
        is Recording -> hit.readerRow(format, strings, otherYear(zone, today))
        is Timeline -> hit.readerRow(format, otherYear(zone, today))
        is Media -> {
            val clock = format.searchTime(time, otherYear(zone, today))
            val item = hit.item
            val byline = listOfNotNull(strings.text(item.kind.label),
                strings.text(R.string.private_record).takeIf { item.batch.private }).joinToString(" · ")
            val detail = item.heading.takeUnless { it == hit.snippet.text }
            ReaderRow("match", hit.snippet.text, clock, detail = detail,
                marks = listOf(hit.snippet.highlight), sources = listOf(MEDIA_SOURCE), byline = byline,
                label = listOfNotNull(clock, byline, hit.snippet.text, detail).joinToString(", "))
        }
    }
}

private fun searchRows(
    days: List<ConversationSearchDay>, timeline: List<TimelineSearchHit>, media: List<MediaHit>,
    zone: ZoneId, partial: Boolean,
): List<ResultItem> = buildList {
    if (partial) add(ResultItem.Partial)
    val phoneByDay = days.associate { it.date to it.hits }
    val timelineByDay = timeline.groupBy(TimelineSearchHit::date)
    val mediaByDay = media.groupBy { java.time.Instant.ofEpochMilli(it.item.batch.savedAt).atZone(zone).toLocalDate() }
    for (date in (phoneByDay.keys + timelineByDay.keys + mediaByDay.keys).sortedDescending()) {
        val rows = mutableListOf<ResultItem>()
        phoneByDay[date].orEmpty().mapTo(rows, ResultItem::Recording)
        timelineByDay[date].orEmpty().mapTo(rows, ResultItem::Timeline)
        mediaByDay[date].orEmpty().mapTo(rows, ResultItem::Media)
        rows.sortByDescending { it.time }
        addAll(rows)
    }
}

@Composable
internal fun EmptySearchResults(
    reader: SyncDestination?, pendingHistory: String?, upToDate: Boolean,
    askLabel: Int?, canSubmit: Boolean, onAsk: () -> Unit,
) {
    val message = emptySearchText(reader, pendingHistory, upToDate) ?: return
    val strings = uiStrings()
    Column(Modifier.padding(horizontal = 20.dp, vertical = 24.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(strings.text(message), style = MaterialTheme.typography.titleLarge,
            color = tacitColors.muted, fontFamily = FontFamily.Serif)
        if (askLabel != null) Box(Modifier.offset(x = (-12).dp)) {
            TextAction(strings.text(askLabel), onAsk, enabled = canSubmit, color = tacitColors.accent)
        }
    }
}

@Composable
internal fun ConversationSearchInput(
    query: String, onChange: (String) -> Unit, modifier: Modifier = Modifier,
    canAsk: Boolean, canSubmit: Boolean, onAsk: () -> Unit, onBack: () -> Unit, onSearch: () -> Unit,
    placeholder: String = uiStrings().text(R.string.search_phone_conversations),
    fromAsk: Boolean = false, onComputer: Boolean = false,
) {
    val strings = uiStrings()
    val height = searchFieldHeight()
    PageBar(strings.text(if (fromAsk) R.string.ask_records else R.string.search), onBack)
    val gutter = MobileLayout.gutter.dp
    if (fromAsk) Row(Modifier.padding(start = gutter, end = gutter, top = 16.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(if (onComputer) PhIcons.Computer else PhIcons.Phone, null, Modifier.size(16.dp), tint = tacitColors.muted)
        Caption(strings.text(if (onComputer) R.string.ask_desktop_scope else R.string.ask_mobile_scope))
    }
    Row(
        Modifier.fillMaxWidth().padding(start = gutter, end = if (canAsk && query.isNotBlank()) 8.dp else gutter,
            top = 8.dp, bottom = 16.dp),
        verticalAlignment = Alignment.Top,
    ) {
        SearchField(query, onChange, placeholder, onSearch, Modifier.weight(1f).then(modifier), showLens = !fromAsk)
        // Asking needs a question; until there is one the button is not there rather than grey.
        if (canAsk && query.isNotBlank()) Box(Modifier.heightIn(min = height), contentAlignment = Alignment.Center) {
            TextAction(strings.text(R.string.ask), onAsk, enabled = canSubmit, color = tacitColors.accent)
        }
    }
}

/** Keep the actual hit visible even when a long title or larger type pushes it past the second line. */
@Composable
internal fun SearchExcerpt(snippet: ConversationSnippet) {
    val mark = tacitColors.searchMark
    val text = remember(snippet, mark) {
        buildAnnotatedString {
            append(snippet.text)
            addStyle(mark, snippet.highlight.first, snippet.highlight.last + 1)
        }
    }
    val measure = rememberTextMeasurer()
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val layout = measure.measure(text, readingTextStyle, overflow = TextOverflow.Ellipsis,
            maxLines = 2, constraints = constraints.copy(minWidth = 0))
        val end = layout.getLineEnd(layout.lineCount - 1, visibleEnd = true)
        val excerpt = if (end > snippet.highlight.last || snippet.highlight.first == 0) text
            else AnnotatedString("…") + text.subSequence(snippet.highlight.first, text.length)
        Text(excerpt, style = readingTextStyle, color = tacitColors.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun SearchResult(row: ReaderRow, onClick: () -> Unit) {
    val mark = tacitColors.searchMark
    Column(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = row.label.orEmpty() }.padding(vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        ActivityByline(row.time.orEmpty(), sources = row.sources) { if (row.byline != null) Caption(row.byline) }
        SearchExcerpt(ConversationSnippet(row.text, row.marks.first()))
        if (!row.detail.isNullOrBlank()) Text(buildAnnotatedString {
            append(row.detail)
            row.detailMarks.forEach { addStyle(mark, it.first, it.last + 1) }
        }, style = MaterialTheme.typography.bodySmall, color = tacitColors.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

/** Put the matched words first. A window title matching its own snippet only needs to appear once. */
private fun TimelineSearchHit.readerRow(format: UiFormat, year: Boolean): ReaderRow {
    val excerpt = snippet?.takeUnless { titleMatch != null && it.text.trim('…') in title }
    val lead = excerpt ?: ConversationSnippet(title, requireNotNull(titleMatch))
    val under = when {
        segment == null && original?.bodyRange == null -> null
        excerpt != null -> title
        else -> description
    }
    val time = format.searchTime(start.toEpochMilli(), year)
    val sources = (original?.let { listOf(it.source) } ?: segment?.item?.sources.orEmpty()).distinct()
    val names = sources.map(format::sourceName)
    val label = (listOf(time) + names + listOfNotNull(lead.text, under))
        .filter(String::isNotBlank).distinct().joinToString(", ")
    return ReaderRow("match", lead.text, time, detail = under, marks = listOf(lead.highlight),
        detailMarks = if (excerpt != null && under != null) listOfNotNull(titleMatch) else emptyList(),
        sources = sources, byline = names.singleOrNull(), label = label)
}

private fun ConversationSearchHit.readerRow(format: UiFormat, strings: UiStrings, year: Boolean): ReaderRow {
    val detail = title.ifBlank { format.conversationTitle(conversation.private) }.takeUnless { it == snippet.text }
    val metadata = listOfNotNull(format.sourceName(Sources.AUDIO),
        strings.text(R.string.private_record).takeIf { conversation.private },
        count.takeIf { it > 1 }?.let { strings.quantity(R.plurals.search_match_count, it, countLabel(it)) })
    val label = (listOf(format.dateAndClock(conversation.start, year = true)) + metadata + listOfNotNull(snippet.text, detail))
        .joinToString(", ")
    return ReaderRow("match", snippet.text, format.searchTime(conversation.start, year, conversation.end), detail = detail,
        marks = listOf(snippet.highlight), sources = listOf(Sources.AUDIO), byline = metadata.joinToString(" · "),
        label = label)
}
