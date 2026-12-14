package top.jinso.tacit.ui

import android.net.ConnectivityManager
import android.net.Network
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.TacitApp
import top.jinso.tacit.ask.AskContract
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.ask.AskReply
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.sync.TimelineOriginal
import top.jinso.tacit.sync.TimelineOriginalAccess
import top.jinso.tacit.ui.components.PageBar
import top.jinso.tacit.ui.components.ReadRetryRow
import top.jinso.tacit.ui.components.ProgressLine

@Composable
internal fun AskPanel(
    pending: Boolean, answer: AskReply?, error: String?, followUp: Boolean, scopeLabel: Int,
    onCancel: () -> Unit, onFollowUp: () -> Unit, onCite: (AskEvidence) -> Unit,
) {
    val strings = uiStrings()
    val format = uiFormat()
    val accent = tacitColors.accent
    LazyColumn(contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 32.dp)) {
        when {
            pending -> item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(strings.text(R.string.ask_looking), Modifier.weight(1f), color = tacitColors.muted, style = readingTextStyle)
                    TextButton(onCancel) { Text(strings.text(R.string.cancel)) }
                }
                ProgressLine()
            }
            error != null -> item {
                Text(error, color = tacitColors.attention, style = readingTextStyle)
            }
            answer != null -> {
                item {
                    Text(strings.text(scopeLabel), Modifier.padding(bottom = 8.dp), color = tacitColors.muted,
                        style = MaterialTheme.typography.bodySmall)
                }
                val byNumber = answer.evidence.associateBy(AskEvidence::n)
                val sentences = answer.answer.sentences
                if (sentences.isEmpty()) {
                    item {
                        Text(strings.text(R.string.ask_not_found), color = tacitColors.muted, style = readingTextStyle)
                    }
                    if (answer.queries.isNotEmpty()) item {
                        // One quiet line of what was looked for; the answer, not the search terms, is the point.
                        val conditions = answer.queries.joinToString(if (format.lang == AppLang.ZH) "、" else "; ") { query ->
                            val dates = listOfNotNull(query.from, query.to).distinct().joinToString("–")
                            listOfNotNull(query.keywords.takeIf(String::isNotBlank), dates.takeIf(String::isNotBlank),
                                query.source?.let(format::sourceName)).joinToString(", ")
                        }
                        Text(strings.text(R.string.ask_searched, conditions), Modifier.padding(top = 12.dp),
                            color = tacitColors.muted, style = MaterialTheme.typography.bodySmall)
                    }
                } else items(sentences) { sentence ->
                    Text(buildAnnotatedString {
                        append(sentence.text)
                        for (number in sentence.cites) {
                            val evidence = byNumber[number] ?: continue
                            append(" ")
                            withLink(LinkAnnotation.Clickable("ask-cite-$number", TextLinkStyles(style = SpanStyle(color = accent))) {
                                onCite(evidence)
                            }) { append("[$number]") }
                        }
                    }, Modifier.padding(bottom = 12.dp), color = tacitColors.readingBody, style = readingTextStyle)
                }
                // Following up on "nothing found" has nothing to follow; the question stays in the box to reword.
                if (followUp && sentences.isNotEmpty()) item {
                    TextButton(onFollowUp, contentPadding = PaddingValues(end = 12.dp)) { Text(strings.text(R.string.ask_follow_up)) }
                }
            }
        }
    }
}

@Composable
internal fun rememberAskNetwork(app: TacitApp, active: Boolean): Network? {
    val manager = remember(app) { app.getSystemService(ConnectivityManager::class.java) }
    val network by produceState<Network?>(manager.activeNetwork, manager, active) {
        if (!active) return@produceState
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { value = network }
            override fun onLost(network: Network) { if (value == network) value = null }
        }
        manager.registerDefaultNetworkCallback(callback)
        try {
            value = manager.activeNetwork
            awaitCancellation()
        } finally {
            manager.unregisterNetworkCallback(callback)
        }
    }
    return network
}

internal data class AskOriginalSelection(val destination: SyncDestination, val evidence: AskEvidence)

@Composable
internal fun AskOriginalDetail(app: TacitApp, selection: AskOriginalSelection, invalidation: Long, onBack: () -> Unit) {
    val strings = uiStrings()
    val active = LocalContentActive.current
    var retry by remember(selection) { mutableIntStateOf(0) }
    var failed by remember(selection, invalidation, retry) { mutableStateOf(false) }
    var focus by remember(selection, invalidation, retry) { mutableStateOf<IntRange?>(null) }
    var records by remember(selection, invalidation, retry) { mutableStateOf<List<TimelineOriginal>?>(null) }
    LaunchedEffect(active, selection, invalidation, retry) {
        if (!active) return@LaunchedEffect
        try {
            val fetched = app.sync.timelineOriginals(setOf(selection.evidence.recordId),
                TimelineOriginalAccess.ASK, pinnedVersion = selection.evidence.versionId, expectedViewer = selection.destination)
            val exact = fetched.singleOrNull()?.takeIf { it.id == selection.evidence.recordId && !it.bodyExpired }
            focus = exact?.let {
                withContext(Dispatchers.Default) { AskContract.citationRange(it.body, selection.evidence.quote) }
            }
            records = fetched
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            failed = true
        }
    }
    Column(Modifier.fillMaxSize()) {
        PageBar("", onBack)
        LazyColumn(contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 32.dp)) {
            val result = records
            when {
                failed -> item { ReadRetryRow(strings.text(R.string.originals_unavailable), { retry++ }) }
                result == null -> item { ProgressLine() }
                result.isEmpty() -> item { Text(strings.text(R.string.originals_empty), color = tacitColors.muted, style = readingTextStyle) }
                else -> items(result, key = TimelineOriginal::id) { record ->
                    OriginalRecord(record, Modifier.fillMaxWidth(), citation = focus)
                }
            }
        }
    }
}
