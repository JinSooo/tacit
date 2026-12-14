package top.jinso.tacit.ui

import top.jinso.tacit.data.DiagnosticButton
import android.os.SystemClock
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.Alignment
import androidx.compose.ui.unit.dp
import top.jinso.tacit.ui.components.TextAction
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
import java.time.OffsetDateTime
import java.time.ZoneId

private const val ORGANIZING_MS = 120_000L
private const val ERROR_MS = 12_000L
internal const val ORGANIZE_POLL_MS = 10_000L
/** After the computer finishes, the organized segments still have to reach the phone. */
private const val SYNC_MS = 60_000L
/** Shares the line with the action, so it gives the button back after a minute. */
private const val UNFINISHED_MS = 60_000L

internal sealed interface OrganizeNowStatus {
    data object Ready : OrganizeNowStatus
    data object Unavailable : OrganizeNowStatus
    /** [request] is followed until the computer finishes it; without one this ends when the drafts change. */
    data class Working(val drafts: List<LocalTimelineItem>, val expires: Long, val request: String? = null) : OrganizeNowStatus
    /** [time] fills the "continues at" clock. A note for a request still in the queue turns back into [Working]. */
    data class Note(val text: Int, val expires: Long, val time: String? = null, val request: String? = null) : OrganizeNowStatus
    /** Drafts that started before the tap and the computer could not organize; gone once they are organized. */
    data class Unfinished(val count: Int, val before: Instant, val expires: Long) : OrganizeNowStatus
}

internal fun organizeNowStatus(
    status: OrganizeNowStatus, drafts: List<LocalTimelineItem>, elapsed: Long,
): OrganizeNowStatus = when (status) {
    is OrganizeNowStatus.Working -> status.takeIf { (it.request != null || it.drafts == drafts) && elapsed < it.expires } ?: OrganizeNowStatus.Ready
    is OrganizeNowStatus.Note -> when {
        elapsed < status.expires -> status
        status.request != null -> OrganizeNowStatus.Working(drafts, elapsed + ORGANIZING_MS, status.request)
        else -> OrganizeNowStatus.Ready
    }
    is OrganizeNowStatus.Unfinished -> status.takeIf { elapsed < it.expires && drafts.any { draft -> draft.item.start < it.before } }
        ?: OrganizeNowStatus.Ready
    else -> status
}

/**
 * What the request the phone is following says now (docs/rules/timeline.md「现在整理」): paused with why and until
 * when, still working, finished with drafts left, or failed. Null keeps the current state and stops following.
 */
internal fun organizeFollow(
    reply: JSONObject, drafts: List<LocalTimelineItem>, now: Instant, elapsed: Long, zone: ZoneId = ZoneId.systemDefault(),
): OrganizeNowStatus? {
    val request = reply.optJSONObject("request") ?: return null
    val id = request.optString("id").ifEmpty { return null }
    return when (request.optString("status")) {
        "queued", "running" -> organizeCooldown(reply, now, elapsed, zone)?.copy(request = id)
            ?: OrganizeNowStatus.Working(drafts, elapsed + ORGANIZING_MS, id)
        "done" -> {
            val left = request.optInt("unfinished_drafts", 0)
            val before = runCatching { Instant.parse(request.getString("created_at")) }.getOrNull()
            if (left > 0 && before != null) OrganizeNowStatus.Unfinished(left, before, elapsed + UNFINISHED_MS)
            else OrganizeNowStatus.Working(drafts, elapsed + SYNC_MS)
        }
        "failed" -> OrganizeNowStatus.Note(modelErrorLabel(request.optString("error")), elapsed + ERROR_MS)
        else -> null
    }
}

private fun modelErrorLabel(code: String) = when (code.substringBefore(':')) {
    "rate_limited" -> R.string.model_error_rate_limit
    "quota" -> R.string.model_error_quota
    "network" -> R.string.model_error_network
    "timeout" -> R.string.model_error_timeout
    "server_error" -> R.string.model_error_server
    "auth", "key_unbound" -> R.string.model_error_auth
    "bad_request" -> R.string.model_error_rejected
    "config_error" -> R.string.model_error_config
    "schema_mismatch", "invalid_json" -> R.string.model_error_format
    else -> R.string.organize_cooldown
}

internal fun organizeNowVisible(today: Boolean, drafts: Int, view: Boolean, connected: Boolean, status: OrganizeNowStatus) =
    today && drafts > 0 && view && connected && status != OrganizeNowStatus.Unavailable

/** Pauses the computer recovers from by itself say why and when it continues; the rest keep their own wording. */
internal fun organizeCooldown(reply: JSONObject, now: Instant, elapsed: Long, zone: ZoneId = ZoneId.systemDefault()): OrganizeNowStatus.Note? {
    val cooldown = reply.optJSONObject("cooldown") ?: return null
    val kind = cooldown.optString("kind")
    val waiting = when (kind) {
        "server_error", "timeout" -> R.string.organize_waiting_busy
        "network" -> R.string.organize_waiting_network
        "rate_limited" -> R.string.organize_waiting_rate_limit
        "quota" -> R.string.organize_waiting_quota
        else -> null
    }
    val until = runCatching { OffsetDateTime.parse(cooldown.getString("until")).toInstant() }.getOrNull()
    val time = until?.takeIf { waiting != null }?.let { "%02d:%02d".format(it.atZone(zone).hour, it.atZone(zone).minute) }
    val label = if (time != null) waiting!! else when (kind) {
        "rate_limited" -> R.string.model_error_rate_limit
        "quota" -> R.string.model_error_quota
        "network" -> R.string.model_error_network
        "config_error" -> R.string.model_error_config
        "budget" -> R.string.organize_daily_limit
        else -> R.string.organize_cooldown
    }
    val remaining = until?.let { java.time.Duration.between(now, it).toMillis() } ?: ERROR_MS
    return remaining.takeIf { it > 0 }?.let { OrganizeNowStatus.Note(label, elapsed + it, time) }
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
            is OrganizeNowStatus.Unfinished -> status.expires
            else -> return@LaunchedEffect
        }
        delay((expires - SystemClock.elapsedRealtime()).coerceAtLeast(0))
        if (session.status === status) session.status = organizeNowStatus(status, drafts, SystemClock.elapsedRealtime())
    }
    // Follow the request while this page is open, so a queue held by a model pause never looks like it gave up.
    val following = (status as? OrganizeNowStatus.Working)?.request ?: (status as? OrganizeNowStatus.Note)?.request
    val currentDrafts by rememberUpdatedState(drafts)
    LaunchedEffect(session, following) {
        val request = following ?: return@LaunchedEffect
        while (true) {
            delay(ORGANIZE_POLL_MS)
            val reply = try { app.sync.organizeTimelineStatus(request) } catch (error: CancellationException) { throw error } catch (_: Exception) { continue }
            val current = session.status
            val next = reply?.let { organizeFollow(it, currentDrafts, Instant.now(), SystemClock.elapsedRealtime()) }
            // The state moved on while asking (a pause ended, the drafts synced): ask again next time.
            if (session.status !== current) continue
            if (next == null) {
                // An older computer cannot report the request: wait for the drafts to change, as before.
                session.status = when (current) {
                    is OrganizeNowStatus.Working -> current.copy(request = null)
                    is OrganizeNowStatus.Note -> current.copy(request = null)
                    else -> current
                }
                return@LaunchedEffect
            }
            if (next != current) session.status = next
        }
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
                    val next = organizeFollow(reply, drafts, Instant.now(), SystemClock.elapsedRealtime())
                        ?: organizeCooldown(reply, Instant.now(), SystemClock.elapsedRealtime())
                    if (session.status === working && next != null) session.status = next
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

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun OrganizeNowLine(action: OrganizeNowAction, filtered: Boolean, modifier: Modifier = Modifier) {
    val strings = uiStrings()
    val text = when (val status = action.status) {
        // The request and count always span the whole day. Wrap the action as a unit at large font sizes.
        OrganizeNowStatus.Ready -> {
            val count = if (filtered) R.plurals.organize_day_draft_count else R.plurals.organize_draft_count
            val label = if (filtered) R.string.organize_all_drafts else R.string.organize_now
            FlowRow(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(strings.quantity(count, action.drafts, countLabel(action.drafts)),
                    Modifier.align(Alignment.CenterVertically), style = MaterialTheme.typography.bodyMedium, color = tacitColors.muted)
                TextAction(strings.text(label), action.request, color = tacitColors.accent)
            }
            return
        }
        is OrganizeNowStatus.Working -> strings.text(R.string.organizing_now)
        is OrganizeNowStatus.Note -> status.time?.let { strings.text(status.text, it) } ?: strings.text(status.text)
        is OrganizeNowStatus.Unfinished -> strings.quantity(R.plurals.organize_unfinished, status.count, countLabel(status.count))
        OrganizeNowStatus.Unavailable -> return
    }
    Box(modifier.fillMaxWidth().heightIn(min = 48.dp), contentAlignment = Alignment.CenterStart) {
        Text(text, style = MaterialTheme.typography.bodyMedium, color = tacitColors.muted)
    }
}
