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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.data.Vault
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
    onBack: () -> Unit, onHit: (ConversationSearchHit) -> Unit,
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
    // Results stay on screen while new recordings arrive; a quieter refresh replaces them in place.
    val visible = state.result?.takeIf { it.phrase == phrase && it.zone == zone }
    var index by remember(vault, audio, revision) { mutableStateOf<PhoneConversationSearch?>(null) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(active, phrase, revision, zone, retry) {
        if (!active || phrase.isEmpty() || visible?.revision == revision) return@LaunchedEffect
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
    Column(Modifier.fillMaxSize().imePadding()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 4.dp, end = 20.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = { keyboard?.hide(); onBack() }) {
                Icon(Icons.AutoMirrored.Outlined.ArrowBack, strings.text(R.string.back))
            }
            OutlinedTextField(
                value = state.query,
                onValueChange = {
                    if (state.query.trim() != it.trim()) {
                        state.result = null
                        state.list.requestScrollToItem(0)
                    }
                    state.query = it
                },
                modifier = Modifier.weight(1f).focusRequester(focus)
                    .semantics { contentDescription = strings.text(R.string.search_phone_conversations) },
                placeholder = {
                    Text(strings.text(R.string.search_phone_conversations), maxLines = 1, overflow = TextOverflow.Ellipsis)
                },
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }),
            )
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
                            onHit(hit)
                        }
                    }
                }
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
