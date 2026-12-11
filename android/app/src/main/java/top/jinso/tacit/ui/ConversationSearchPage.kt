package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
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

internal class ConversationSearchState {
    val list = LazyListState()
    var query by mutableStateOf("")
    var focusedOnce = false
    var result by mutableStateOf<ConversationSearchResult?>(null)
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
    val configured by produceState(Pair<SyncDestination?, Boolean>(null, false), vault, revision.vault, syncVersion) {
        value = withContext(Dispatchers.IO) { vault.syncConnection().askViewer() to (vault.summaryModel().configuredAskModel() != null) }
    }
    val pairedViewer = configured.first?.takeIf { network != null }
    var computerUnavailable by remember(pairedViewer, network, syncVersion) { mutableStateOf(false) }
    val viewer = pairedViewer?.takeUnless { computerUnavailable }
    val canAsk = showAskButton(viewer, configured.second)
    val scope = rememberCoroutineScope()
    val askSession = remember { AskSession() }
    var askJob by remember { mutableStateOf<Job?>(null) }
    var askReply by remember { mutableStateOf<AskReply?>(null) }
    var askError by remember { mutableStateOf<String?>(null) }
    var answerScope by remember { mutableStateOf<AskScope?>(null) }
    var followUp by remember { mutableStateOf(false) }
    fun clearAsk() {
        askJob?.cancel()
        askJob = null
        askReply = null
        askError = null
        answerScope = null
        followUp = false
        askSession.clear()
    }
    DisposableEffect(active) {
        if (!active) clearAsk()
        onDispose { clearAsk() }
    }
    LaunchedEffect(configured.first, invalidation) {
        val answeredBy = answerScope as? AskScope.Computer
        if (answeredBy != null) clearAsk()
        else askSession.clearComputerHistory()
    }
    LaunchedEffect(vaultVersion) {
        val evidence = askReply?.evidence
        if (answerScope == AskScope.Phone && !evidence.isNullOrEmpty() &&
            !withContext(Dispatchers.IO) { vault.hasAskVersions(evidence) } && askReply?.evidence == evidence) {
            clearAsk()
        }
    }
    // Results stay on screen while new recordings arrive; a quieter refresh replaces them in place.
    val visible = state.result?.takeIf { it.phrase == phrase && it.zone == zone }
    var index by remember(vault, audio, revision) { mutableStateOf<PhoneConversationSearch?>(null) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(active, phrase, revision, zone, retry, askJob != null, askReply != null, askError != null) {
        if (!active || phrase.isEmpty() || visible?.revision == revision || askJob != null || askReply != null || askError != null) return@LaunchedEffect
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
        if (!active || !canAsk || askJob != null || !validAskQuestion(phrase)) return
        keyboard?.hide()
        if (!followUp) askSession.clear()
        followUp = false
        askReply = null
        askError = null
        val computer = viewer?.let(AskScope::Computer)
        val computerHistory = computer?.let(askSession::history).orEmpty()
        val phoneHistory = askSession.phoneHistory()
        val task = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val remote = computer?.let { app.sync.askComputerIfReachable(it.destination, phrase, computerHistory, format.lang) }
                val route = if (remote != null) checkNotNull(computer) else AskScope.Phone
                val reply = remote ?: run {
                    if (computer != null) computerUnavailable = true
                    val history = withContext(Dispatchers.IO) { phoneHistory.filter { vault.hasAskVersions(it.evidence) }.map { it.turn } }
                    askPhoneConversations(vault, audio, phrase, history, format.lang, clock.now.atZone(zone))
                }
                when {
                    reply == null -> askError = strings.text(R.string.ask_computer_unavailable)
                    reply.error != null -> askError = modelError(reply)
                    else -> {
                        answerScope = route
                        askReply = reply
                        askSession.remember(route, phrase, reply)
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: SummaryFailure) {
                askError = error.error.reason(strings)
            } catch (_: Exception) {
                askError = strings.text(R.string.ask_failed)
            } finally {
                if (askJob == currentCoroutineContext()[Job]) askJob = null
            }
        }
        askJob = task
        task.start()
    }
    fun openCitation(evidence: AskEvidence) {
        if (!active) return
        when (val source = answerScope) {
            is AskScope.Computer -> onRemoteCitation(source.destination, evidence)
            AskScope.Phone -> scope.launch {
                val answer = askReply
                try {
                    val row = withContext(Dispatchers.IO) {
                        val data = loadPhoneConversationSearch(vault, audio)
                        if (!vault.hasAskVersions(listOf(evidence))) null
                        else data.rows.find { !it.private && it.records.any { record -> record.id == evidence.recordId } }
                    }
                    if (askReply !== answer) return@launch
                    if (row != null && answerScope == AskScope.Phone) {
                        onHit(row.records, ConversationSearchTarget(evidence.recordId, ""))
                    } else {
                        clearAsk()
                        askError = strings.text(R.string.originals_empty)
                    }
                } catch (error: CancellationException) {
                    throw error
                } catch (_: Exception) {
                    if (askReply === answer) askError = strings.text(R.string.originals_unavailable)
                }
            }
            null -> Unit
        }
    }
    Column(Modifier.fillMaxSize().imePadding()) {
        ConversationSearchInput(state.query, onChange = {
            if (state.query.trim() != it.trim()) {
                if (!followUp) clearAsk()
                state.result = null
                state.list.requestScrollToItem(0)
            }
            state.query = it
        }, modifier = Modifier.focusRequester(focus), canAsk = canAsk,
            canSubmit = askJob == null && validAskQuestion(phrase), onAsk = ::submitAsk,
            onBack = { keyboard?.hide(); onBack() }, onSearch = { keyboard?.hide() },
        )
        if (askJob != null || askReply != null || askError != null) {
            AskPanel(askJob != null, askReply, askError, canAsk, onCancel = ::clearAsk, onFollowUp = {
                askReply = null
                askError = null
                followUp = true
                state.query = ""
                focus.requestFocus()
                keyboard?.show()
            }, onCite = ::openCitation)
            return@Column
        }
        if (visible == null) return@Column
        val days = visible.days
        if (days == null) {
            ReadRetryRow(strings.text(R.string.operation_failed), {
                app.recentOperations.record(DiagnosticButton.RETRY)
                state.result = null
                retry++
            },
                Modifier.padding(horizontal = 24.dp, vertical = 24.dp))
        } else if (days.isEmpty()) {
            Text(
                strings.text(R.string.search_no_results),
                Modifier.padding(horizontal = 24.dp, vertical = 24.dp),
                style = MaterialTheme.typography.titleLarge, color = tacitColors.muted, fontFamily = FontFamily.Serif,
            )
        } else LazyColumn(
            state = state.list, contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 32.dp),
        ) {
            days.forEach { day ->
                item(key = "day-${day.date}") {
                    val start = day.date.atStartOfDay(zone).toInstant().toEpochMilli()
                    Text(
                        format.calendarDate(start, year = day.date.year != clock.today.year),
                        Modifier.padding(top = 16.dp, bottom = 4.dp).semantics { heading() },
                        style = MaterialTheme.typography.titleLarge, fontFamily = FontFamily.Serif,
                    )
                }
                items(day.hits, key = { "conversation-${it.conversation.key}" }) { hit ->
                    SearchConversationRow(hit) {
                        // The conversation page reads the current text itself, so a tap never waits for a refresh.
                        if (active && state.query.trim() == phrase) {
                            keyboard?.hide()
                            onHit(hit.conversation.records, hit.target)
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun ConversationSearchInput(
    query: String, onChange: (String) -> Unit, modifier: Modifier = Modifier,
    canAsk: Boolean, canSubmit: Boolean, onAsk: () -> Unit, onBack: () -> Unit, onSearch: () -> Unit,
) {
    val strings = uiStrings()
    Row(
        Modifier.fillMaxWidth().padding(start = 4.dp, end = 20.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = onBack) {
            Icon(Icons.AutoMirrored.Outlined.ArrowBack, strings.text(R.string.back), tint = tacitColors.ink)
        }
        OutlinedTextField(
            value = query,
            onValueChange = onChange,
            modifier = Modifier.weight(1f).then(modifier)
                .semantics { contentDescription = strings.text(R.string.search_phone_conversations) },
            placeholder = {
                Text(strings.text(R.string.search_phone_conversations), maxLines = 1, overflow = TextOverflow.Ellipsis)
            },
            singleLine = true,
            trailingIcon = if (canAsk) {
                { TextButton(onAsk, enabled = canSubmit, shape = MaterialTheme.shapes.small) { Text(strings.text(R.string.ask)) } }
            } else null,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { onSearch() }),
        )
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
    val accessibility = listOfNotNull(
        format.dateAndClock(start, year = true), title, hit.snippet.text, count,
        strings.text(R.string.private_record).takeIf { hit.conversation.private },
    ).joinToString(", ")
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onClick)
            .clearAndSetSemantics { contentDescription = accessibility }.padding(vertical = 12.dp),
    ) {
        Caption(format.clock(start), Modifier.width(format.timeColumnWidth.dp), color = tacitColors.ink)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(excerpt, color = tacitColors.readingBody, style = readingTextStyle, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(title, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (hit.conversation.private) PrivacyLock()
                if (count != null) Caption(count)
            }
        }
    }
}
