package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import android.os.SystemClock
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withLink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.MacUnavailable
import top.jinso.tacit.sync.RelayWaiting
import top.jinso.tacit.sync.OrganizeTimelineUnavailable
import java.time.Instant

private const val ORGANIZING_MS = 120_000L
private const val ERROR_MS = 12_000L

internal sealed interface OrganizeNowStatus {
    data object Ready : OrganizeNowStatus
    data object Unavailable : OrganizeNowStatus
    data class Working(val drafts: List<LocalTimelineItem>, val expires: Long) : OrganizeNowStatus
    data class Note(val text: Int, val expires: Long) : OrganizeNowStatus
}

internal fun organizeNowStatus(
    status: OrganizeNowStatus, drafts: List<LocalTimelineItem>, elapsed: Long,
): OrganizeNowStatus = when (status) {
    is OrganizeNowStatus.Working -> status.takeIf { it.drafts == drafts && elapsed < it.expires } ?: OrganizeNowStatus.Ready
    is OrganizeNowStatus.Note -> status.takeIf { elapsed < it.expires } ?: OrganizeNowStatus.Ready
    else -> status
}

internal fun organizeNowVisible(today: Boolean, drafts: Int, view: Boolean, connected: Boolean, status: OrganizeNowStatus) =
    today && drafts > 0 && view && connected && status != OrganizeNowStatus.Unavailable

internal fun organizeCooldown(reply: JSONObject, now: Instant, elapsed: Long): OrganizeNowStatus.Note? {
    val cooldown = reply.optJSONObject("cooldown") ?: return null
    val label = when (cooldown.optString("kind")) {
        "rate_limited" -> R.string.model_error_rate_limit
        "quota" -> R.string.model_error_quota
        "network" -> R.string.model_error_network
        "config_error" -> R.string.model_error_config
        "budget" -> R.string.organize_daily_limit
        else -> R.string.organize_cooldown
    }
    val until = runCatching { Instant.parse(cooldown.getString("until")) }.getOrNull()
    val remaining = until?.let { java.time.Duration.between(now, it).toMillis() } ?: ERROR_MS
    return remaining.takeIf { it > 0 }?.let { OrganizeNowStatus.Note(label, elapsed + it) }
}

/** Held with the reading state so rotating the phone does not forget what this computer supports. */
internal class OrganizeNowSession(val destination: SyncDestination) {
    var status by mutableStateOf<OrganizeNowStatus>(OrganizeNowStatus.Ready)
}

internal data class OrganizeNowAction(val status: OrganizeNowStatus, val drafts: Int, val request: () -> Unit)

@Composable
internal fun rememberOrganizeNowAction(
    app: TacitApp, session: OrganizeNowSession?, drafts: List<LocalTimelineItem>, viewingToday: Boolean, view: Boolean,
): OrganizeNowAction? {
    if (session == null) return null
    val scope = rememberCoroutineScope()
    val previous = session.status
    val status = organizeNowStatus(previous, drafts, SystemClock.elapsedRealtime())
    LaunchedEffect(session, previous, status) {
        if (session.status === previous && previous !== status) session.status = status
        val expires = when (status) {
            is OrganizeNowStatus.Working -> status.expires
            is OrganizeNowStatus.Note -> status.expires
            else -> return@LaunchedEffect
        }
        delay((expires - SystemClock.elapsedRealtime()).coerceAtLeast(0))
        if (session.status === status) session.status = OrganizeNowStatus.Ready
    }
    if (!organizeNowVisible(viewingToday, drafts.size, view, connected = true, status = status)) return null

    return OrganizeNowAction(status, drafts.size) {
        val now = SystemClock.elapsedRealtime()
        if (organizeNowStatus(session.status, drafts, now) == OrganizeNowStatus.Ready) {
            app.recentOperations.record(DiagnosticButton.SUMMARY_RUN)
            val working = OrganizeNowStatus.Working(drafts, now + ORGANIZING_MS)
            session.status = working
            scope.launch {
                try {
                    val reply = app.sync.organizeTimelineNow()
                    val note = organizeCooldown(reply, Instant.now(), SystemClock.elapsedRealtime())
                    if (session.status === working && note != null) session.status = note
                } catch (error: CancellationException) {
                    throw error
                } catch (_: OrganizeTimelineUnavailable) {
                    session.status = OrganizeNowStatus.Unavailable
                } catch (error: Exception) {
                    if (session.status === working) {
                        val label = when (error) {
                            is MacUnavailable, is RelayWaiting -> R.string.organize_computer_unavailable
                            else -> R.string.organize_request_failed
                        }
                        session.status = OrganizeNowStatus.Note(label, SystemClock.elapsedRealtime() + ERROR_MS)
                    }
                }
            }
        }
    }
}

@Composable
internal fun OrganizeNowLine(action: OrganizeNowAction, modifier: Modifier) {
    val strings = uiStrings()
    val text = when (val status = action.status) {
        OrganizeNowStatus.Ready -> buildAnnotatedString {
            append(strings.quantity(R.plurals.organize_draft_count, action.drafts, countLabel(action.drafts)))
            append(" · ")
            withLink(
                LinkAnnotation.Clickable(
                    "organize-now", TextLinkStyles(style = SpanStyle(color = tacitColors.accent)),
                    linkInteractionListener = { action.request() },
                ),
            ) { append(strings.text(R.string.organize_now)) }
        }
        is OrganizeNowStatus.Working -> buildAnnotatedString { append(strings.text(R.string.organizing_now)) }
        is OrganizeNowStatus.Note -> buildAnnotatedString { append(strings.text(status.text)) }
        OrganizeNowStatus.Unavailable -> return
    }
    Text(text, modifier, style = MaterialTheme.typography.bodyMedium, color = tacitColors.muted)
}
