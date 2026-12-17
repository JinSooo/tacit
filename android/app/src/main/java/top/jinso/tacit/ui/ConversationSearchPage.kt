package top.jinso.tacit.ui

import top.jinso.tacit.ui.components.PhIcons

import top.jinso.tacit.data.DiagnosticButton
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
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
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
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
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.summary.SummaryFailure
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.PrivacyLock
import top.jinso.tacit.ui.components.ReadRetryRow
import java.time.ZoneId
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.foundation.background
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.ui.graphics.SolidColor
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.SyncCoordinator
import top.jinso.tacit.ui.components.SourceIcon
import top.jinso.tacit.ui.components.TextAction
import java.time.LocalDate

// A request can fall back to the phone or finish after a network change. Describe the route that actually answered.
internal fun askScopeText(viewer: SyncDestination?, answeredBy: AskScope? = null): Int = when (answeredBy) {
    is AskScope.Computer -> R.string.ask_computer_scope
    AskScope.Phone -> R.string.ask_phone_scope
    null -> if (viewer != null) R.string.search_ask_computer else R.string.search_ask_phone
}

internal fun emptySearchText(reader: SyncDestination?, pendingHistory: String?, upToDate: Boolean): Int? = when {
    reader != null && pendingHistory == "${reader.hub}:${reader.device}" -> R.string.search_history_incomplete
    // The last page may contain the first match. Check it before announcing a definitive miss.
    reader != null && !upToDate -> null
    else -> R.string.search_no_results
}

// A historical day can arrive after all the original text, or vice versa.
private data class TimelineSearchInput(val days: Map<LocalDate, LocalTimelineDay>, val revision: Long)

internal class ConversationSearchState {
    val list = LazyListState()
    var query by mutableStateOf("")
    var focusedOnce = false
    var result by mutableStateOf<ConversationSearchResult?>(null)
    val ask = ConversationAskState()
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
    val phrase: String, val revision: ConversationSearchRevision, val zone: ZoneId,
    val days: List<ConversationSearchDay>?,
)

@Composable
internal fun ConversationSearchPage(
    state: ConversationSearchState, vault: Vault, app: TacitApp, clock: TimelineClock,
    invalidation: Long, onBack: () -> Unit,
    onHit: (List<HistoryRecord>, ConversationSearchTarget) -> Unit,
    onRemoteCitation: (SyncDestination, AskEvidence) -> Unit,
    timelineDays: Map<LocalDate, LocalTimelineDay> = emptyMap(),
    localRootIds: Set<String> = emptySet(),
    onTimelineHit: (String, LocalDate) -> Unit = { _, _ -> },
    onOriginalHit: (SearchOriginalSelection) -> Unit = {},
    sync: SyncCoordinator = app.sync,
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
    val configured by produceState<Pair<SyncDestination?, Boolean>?>(null, vault, revision.vault, syncVersion) {
        value = withContext(Dispatchers.IO) { vault.syncConnection().askViewer() to (vault.summaryModel().configuredAskModel() != null) }
    }
    val pairedViewer = configured?.first?.takeIf { network != null }
    var computerUnavailable by remember(pairedViewer, network, syncVersion) { mutableStateOf(false) }
    val viewer = pairedViewer?.takeUnless { computerUnavailable }
    val canAsk = showAskButton(viewer, configured?.second == true)
    val scope = rememberCoroutineScope()
    val ask = state.ask
    // Nobody is waiting for an unfinished answer once the page is left.
    DisposableEffect(active) { onDispose { if (ask.job != null) ask.clear() } }
    LaunchedEffect(configured, invalidation, zone) {
        val access = AskAccess((configured ?: return@LaunchedEffect).first, invalidation, zone)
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
    var index by remember(vault, audio, revision) { mutableStateOf<PhoneConversationSearch?>(null) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(active, phrase, revision, zone, retry, ask.job != null, ask.reply != null, ask.error != null) {
        if (!active || phrase.isEmpty() || visible?.revision == revision || ask.job != null || ask.reply != null || ask.error != null) return@LaunchedEffect
        delay(if (visible?.days == null) 240 else 2_000)
        val hits = try {
            val data = index ?: withContext(Dispatchers.IO) { loadPhoneConversationSearch(vault, audio) }.also { index = it }
            withContext(Dispatchers.Default) { data.find(phrase, zone) { ensureActive() } }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        // A failed refresh keeps the results already on screen.
        if (state.query.trim() == phrase && vault.changes.value == revision.vault && audio.changes.value == revision.audio &&
            (hits != null || visible?.days == null)) {
            state.result = ConversationSearchResult(phrase, revision, zone, hits)
        }
    }
    // Stay offline even while a computer is reachable. A withdrawal must clear the old words immediately.
    val originalRevision by sync.originalRevision.collectAsState()
    val withdrawal by sync.originalWithdrawal.collectAsState()
    val reader = configured?.first
    val hasShared = reader != null || timelineDays.isNotEmpty()
    val latest by rememberUpdatedState(TimelineSearchInput(timelineDays, originalRevision))
    var shared by remember(phrase, zone, localRootIds, invalidation, reader, withdrawal) {
        mutableStateOf<List<TimelineSearchHit>?>(null)
    }
    var emptyAt by remember(phrase, invalidation, reader, withdrawal) { mutableStateOf<TimelineSearchInput?>(null) }
    var searchFailed by remember(phrase, reader, retry) { mutableStateOf(false) }
    val asking = ask.job != null || ask.reply != null || ask.error != null
    LaunchedEffect(active, asking, phrase, zone, localRootIds, invalidation, reader, withdrawal, retry, hasShared) {
        if (!active || asking || phrase.isEmpty() || !hasShared) return@LaunchedEffect
        if (visible == null) delay(240)
        // New pages in a background download keep the last good results visible. Withdrawals clear them immediately.
        snapshotFlow { latest }.conflate().collect { input ->
            fun changed() = input != latest
            suspend fun hits(matches: Map<String, OriginalMatch>) = withContext(Dispatchers.Default) {
                findTimelineSegments(input.days, localRootIds, phrase, matches, zone)
            }
            try {
                val matches = if (reader == null) emptyMap() else sync.searchTimelineOriginals(
                    reader, phrase, localRootIds, more = { page: Map<String, OriginalMatch> ->
                        val results = hits(page).take(page.size)
                        withContext(Dispatchers.Main.immediate) {
                            shared = results
                            searchFailed = false
                            // Suspend between pages, holding neither the cache monitor nor the vault.
                            snapshotFlow {
                                changed() || (state.list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1) >= results.size - 8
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
            placeholder = strings.text(
                if (!hasShared) R.string.search_phone_conversations else R.string.search_phone_and_timeline,
            ),
        )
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
        val days = visible?.days.orEmpty()
        val timelineHits = shared.orEmpty()
        val failed = (visible != null && visible.days == null) || searchFailed
        if (failed) {
            ReadRetryRow(strings.text(R.string.operation_failed), {
                app.recentOperations.record(DiagnosticButton.RETRY)
                state.result = null
                retry++
            },
                Modifier.padding(horizontal = 20.dp, vertical = 24.dp))
        }
        if (days.isEmpty() && timelineHits.isEmpty()) {
            if (failed || visible == null || configured == null || (hasShared && shared == null)) return@Column
            val pending by sync.pendingHistory.collectAsState()
            EmptySearchResults(reader, pending, emptyAt == latest,
                if (canAsk) askScopeText(viewer) else null, validAskQuestion(phrase), ::submitAsk)
        } else LazyColumn(
            state = state.list, contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 32.dp),
        ) {
            val phoneByDay = days.associate { it.date to it.hits }
            val timelineByDay = timelineHits.groupBy(TimelineSearchHit::date)
            val dates = (phoneByDay.keys + timelineByDay.keys).sortedDescending()
            dates.forEach { date ->
                item(key = "day-$date") {
                    val start = date.atStartOfDay(zone).toInstant().toEpochMilli()
                    Text(
                        format.calendarDate(start, year = date.year != clock.today.year),
                        Modifier.padding(top = 16.dp, bottom = 4.dp).semantics { heading() },
                        style = MaterialTheme.typography.titleLarge, fontFamily = FontFamily.Serif,
                    )
                }
                val rows = phoneByDay[date].orEmpty().map { it.conversation.start to it } +
                    timelineByDay[date].orEmpty().map { it.start.toEpochMilli() to it }
                items(rows.sortedByDescending { it.first }.map { it.second }, key = { hit ->
                    when (hit) {
                        is ConversationSearchHit -> "conversation-${hit.conversation.key}"
                        is TimelineSearchHit -> hit.resultKey
                        else -> hit.hashCode()
                    }
                }) { hit ->
                    when (hit) {
                        is ConversationSearchHit -> SearchConversationRow(hit) {
                            // The conversation page reads the current text itself, so a tap never waits for a refresh.
                            if (active && state.query.trim() == phrase) {
                                keyboard?.hide()
                                onHit(hit.conversation.records, hit.target)
                            }
                        }
                        is TimelineSearchHit -> SearchTimelineRow(hit) {
                            if (active && state.query.trim() == phrase) {
                                keyboard?.hide()
                                val original = hit.original
                                if (original == null) onTimelineHit(hit.entryKey, hit.date)
                                else if (reader != null) onOriginalHit(SearchOriginalSelection(reader, original.id, phrase))
                            }
                        }
                    }
                }
            }
        }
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
) {
    val strings = uiStrings()
    Row(
        Modifier.fillMaxWidth().padding(start = 4.dp, end = if (canAsk && query.isNotBlank()) 8.dp else 20.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = onBack) {
            Icon(PhIcons.Back, strings.text(R.string.back), tint = tacitColors.ink)
        }
        // A quiet filled field like the Mac's: no heavy outline; clearing sits inside, asking sits outside, apart.
        BasicTextField(
            value = query,
            onValueChange = onChange,
            modifier = Modifier.weight(1f).then(modifier).semantics { contentDescription = placeholder },
            singleLine = true,
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = tacitColors.ink),
            cursorBrush = SolidColor(tacitColors.accent),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { onSearch() }),
            decorationBox = { field ->
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp)
                        .background(tacitColors.fill, MaterialTheme.shapes.medium).padding(start = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(PhIcons.Search, null, Modifier.size(20.dp), tint = tacitColors.muted)
                    Box(Modifier.weight(1f).padding(start = 8.dp, end = if (query.isEmpty()) 12.dp else 0.dp)) {
                        if (query.isEmpty()) Text(placeholder, color = tacitColors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        field()
                    }
                    AnimatedVisibility(query.isNotEmpty(), enter = fadeIn(Motion.quick()), exit = fadeOut(Motion.quick())) {
                        IconButton(onClick = { onChange("") }) {
                            Icon(PhIcons.Close, strings.text(R.string.clear_search), Modifier.size(18.dp), tint = tacitColors.muted)
                        }
                    }
                }
            },
        )
        // Asking needs a question; until there is one the button is not there rather than grey.
        AnimatedVisibility(canAsk && query.isNotBlank(), enter = fadeIn(Motion.quick()) + expandHorizontally(Motion.enter()),
            exit = fadeOut(Motion.quick()) + shrinkHorizontally(Motion.exit())) {
            TextAction(strings.text(R.string.ask), onAsk, enabled = canSubmit, color = tacitColors.accent)
        }
    }
}

/** A computer timeline segment found in search: the words that matched first, the segment's title under them. */
@Composable
private fun SearchTimelineRow(hit: TimelineSearchHit, onClick: () -> Unit) {
    val format = uiFormat()
    val accent = tacitColors.accent
    fun marked(text: String, range: IntRange?) = buildAnnotatedString {
        append(text)
        if (range != null) addStyle(SpanStyle(color = accent, background = accent.copy(alpha = 0.14f)), range.first, range.last + 1)
    }
    // A window's title is both the match and the result's title. Whole and once is enough.
    val snippet = hit.snippet?.takeUnless { hit.titleMatch != null && it.text.trim('…') in hit.title }
    val lead = snippet?.let { marked(it.text, it.highlight) } ?: marked(hit.title, hit.titleMatch)
    val under = when {
        hit.segment == null && hit.original?.bodyRange == null -> AnnotatedString("")
        snippet != null -> marked(hit.title, hit.titleMatch)
        else -> marked(hit.description, null)
    }
    TimelineRowLayout(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = listOfNotNull(format.clock(hit.start.toEpochMilli()), hit.title, hit.original?.snippet?.text ?: hit.description)
                .filter(String::isNotBlank).joinToString(", ") }
            .padding(vertical = 12.dp),
        from = format.clock(hit.start.toEpochMilli()), to = null, onAxis = false,
    ) {
        Column(Modifier.weight(1f).alignByBaseline(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(lead, Modifier.weight(1f), color = tacitColors.readingBody, style = readingTextStyle, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (under.isBlank()) hit.source?.let { SourceIcon(it) }
            }
            if (under.isNotBlank()) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(under, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
                    color = if (snippet != null) tacitColors.ink else tacitColors.muted,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                hit.source?.let { SourceIcon(it) }
            }
        }
    }
}

@Composable
private fun SearchConversationRow(hit: ConversationSearchHit, onClick: () -> Unit) {
    val strings = uiStrings()
    val format = uiFormat()
    val title = hit.title.ifBlank { format.conversationTitle(hit.conversation.private) }
    val start = hit.conversation.start
    val count = hit.count.takeIf { it > 1 }?.let { strings.quantity(R.plurals.search_match_count, it, countLabel(it)) }
    val accent = tacitColors.accent
    val excerpt = remember(hit.snippet, accent) {
        buildAnnotatedString {
            append(hit.snippet.text)
            addStyle(SpanStyle(color = accent, background = accent.copy(alpha = 0.14f)),
                hit.snippet.highlight.first, hit.snippet.highlight.last + 1)
        }
    }
    val distinctTitle = title.takeUnless { it == hit.snippet.text }
    val accessibility = listOfNotNull(
        format.dateAndClock(start, year = true), distinctTitle, hit.snippet.text, count,
        strings.text(R.string.private_record).takeIf { hit.conversation.private },
    ).joinToString(", ")
    TimelineRowLayout(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = accessibility }.padding(vertical = 12.dp),
        from = format.clock(start), to = null, onAxis = false,
    ) {
        Column(Modifier.weight(1f).alignByBaseline(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(excerpt, color = tacitColors.readingBody, style = readingTextStyle, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (distinctTitle != null || hit.conversation.private || count != null) Row(
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (distinctTitle != null) Text(distinctTitle, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (hit.conversation.private) PrivacyLock()
                if (count != null) Caption(count)
            }
        }
    }
}
