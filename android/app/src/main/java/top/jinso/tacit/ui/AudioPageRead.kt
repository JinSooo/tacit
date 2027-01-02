package top.jinso.tacit.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.AudioSpeaker
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.Vault
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull

/** The home retry button can wake the read immediately while automatic retries are backing off. */
internal class AudioPageReadRetry {
    private val requests = Channel<Unit>(Channel.CONFLATED)

    fun request() {
        requests.trySend(Unit)
    }

    suspend fun await(backoffMillis: Long) {
        withTimeoutOrNull(backoffMillis) { requests.receive() }
    }
}

/** Only the active home page retries. A new change notification starts a fresh attempt via collectLatest. */
internal suspend fun <T> retryAudioPageRead(
    onFailure: () -> Unit,
    wait: suspend (Long) -> Unit,
    read: suspend () -> T,
): T {
    var backoff = 1_000L
    while (true) {
        try {
            return read()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            onFailure()
            wait(backoff)
            backoff = (backoff * 2).coerceAtMost(30_000L)
        }
    }
}

// Both revision counters have an initial value. A merge would start the
// first read twice, cancelling one while its disk work can still be running.
internal fun recordingPageChanges(audio: StateFlow<Long>, text: StateFlow<Long>) =
    combine(audio, text) { _, _ -> Unit }

/** Home and an open shared detail use the same current rows, including local corrections and deletions. */
@Composable
internal fun rememberRecordedConversations(
    app: TacitApp, opened: State<Vault?>, reading: ReadingModel, resumed: Int, window: RecordingWindow, active: Boolean,
): Pair<Boolean, () -> Unit> {
    val audio = remember(app) { AudioController(app) }
    val owner = LocalActivity.current as? LifecycleOwner
    var failed by remember { mutableStateOf(false) }
    val retry = remember { AudioPageReadRetry() }
    LaunchedEffect(opened, owner, resumed, active, window) {
        if (!active) return@LaunchedEffect
        // One vault per application. Resume as soon as opening (including
        // recovery) succeeds, without waiting for the next home composition.
        val vault = opened.value ?: snapshotFlow { opened.value }.filterNotNull().first()
        owner?.lifecycle?.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            // Map the library while the home index loads, not during the first layout.
            if (reading.recorded == null) launch(Dispatchers.IO) { prepareMobileReader() }
            recordingPageChanges(audio.changes, vault.changes).collectLatest {
                val restore = reading.restoringRecordId
                // The full read waits for the whole index (and once, for its migration from the old files).
                // Until then show the text grouped by conversation; voice prompts wait for the full read.
                if (reading.recorded == null) {
                    val early = try {
                        withContext(Dispatchers.IO) {
                            // A queued erasure must not strand other text behind the audio index or
                            // briefly restore the removed conversation from a stale transcript head.
                            val scenes = if (vault.pendingActivityAudio().isEmpty()) audio.conversationsBeforeIndex()
                                else emptyList()
                            scenes?.let {
                                // Otherwise a phone row shows alone for a moment, then moves into the computer's segment.
                                app.sync.loadSavedTimeline()
                                recordedConversations(vault, emptyList(), false, scenes, false, window, restore)
                            }
                        }
                    } catch (error: CancellationException) {
                        throw error
                    } catch (_: Exception) { null }
                    if (early != null && reading.recorded == null) reading.recorded = early
                }
                val current = retryAudioPageRead(onFailure = { failed = true }, wait = retry::await) {
                    withContext(Dispatchers.IO) {
                        val page = audio.timelineAudio().get()
                        recordedConversations(vault, page.speakers, page.hasLocalVoice, page.scenes,
                            page.scenes.any { it.audioAvailable }, window, restore).copy(
                                oldestUnprocessedCapture = page.oldestUnprocessedCapture,
                                conversationDeletePending = page.conversationDeletePending,
                            )
                    }
                }
                // The early index can be incomplete. Resolve the saved anchor once against current local rows.
                reading.recorded = current
                reading.restoreConversation(current.rows, vault.segmentFences.value + vault.segmentWithdrawals.value)
                failed = false
            }
        }
    }
    return failed to retry::request
}

private fun recordedConversations(
    vault: Vault, speakers: List<AudioSpeaker>, hasLocalVoice: Boolean, scenes: List<AudioConversation>,
    hasRecordedSpeech: Boolean, window: RecordingWindow, restore: String?,
): RecordedConversations = synchronized(vault) {
    val (rows, roots) = vault.homeRecordings(scenes, window, restore)
    val written = vault.summaries().indexByConversationRoot()
    val excluded = vault.summaryExclusions(roots)
    val summaries = buildMap {
        for (row in rows) row.phoneSummary(written, excluded)?.let { put(row.key, it) }
    }
    val descriptions = localActivityDescriptions(rows, vault.localActivityDescriptions())
    RecordedConversations(speakers, hasLocalVoice, rows, summaries, hasRecordedSpeech, roots, descriptions, window = window)
}

// Keep yesterday and tomorrow ready. Each day also reads the neighbouring
// groups for midnight continuations. Calendar bounds follow local DST.
internal data class RecordingWindow(val day: LocalDate, val zone: ZoneId, val linked: LocalDate? = null) {
    private val first = day.minusDays(1)
    private val last = day.plusDays(1)
    private val range = first.minusDays(1).atStartOfDay(zone).toInstant().toEpochMilli() until
        last.plusDays(2).atStartOfDay(zone).toInstant().toEpochMilli()
    private val extra = linked?.let {
        it.atStartOfDay(zone).toInstant().toEpochMilli() until it.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
    }

    fun shows(date: LocalDate, current: ZoneId) = current == zone && date in first..last
    fun includes(date: LocalDate, current: ZoneId) =
        current == zone && (date == linked || date.atStartOfDay(current).toInstant().toEpochMilli() in range)

    fun needsText(row: AudioConversationRow): Boolean {
        fun overlaps(times: LongRange) = row.start <= times.last && maxOf(row.start, row.end) >= times.first
        return overlaps(range) || (extra != null && overlaps(extra))
    }
}

// Resolve the version and its privacy under the same lock as the body read.
// Offscreen dates keep only metadata until their complete groups are needed.
internal fun Vault.homeRecordings(
    scenes: List<AudioConversation>, window: RecordingWindow, restore: String?,
): Pair<List<AudioConversationRow>, Set<String>> = synchronized(this) {
    val headers = LinkedHashMap<String, HistoryRecord>()
    val corrections = HashMap<String, String>()
    for ((root, correction) in localConversationHeaders()) {
        headers[root.id] = root.withCorrectionPrivacy(correction)
        if (correction != null) corrections[root.id] = correction.id
    }
    val index = phoneConversationRows(scenes, headers)
    fun needs(row: AudioConversationRow) = row.records.isNotEmpty() &&
        (window.needsText(row) || row.records.first().id == restore)
    fun version(record: HistoryRecord) = corrections[record.id] ?: record.id
    val ids = buildList {
        for (row in index) if (needs(row)) row.records.mapTo(this, ::version)
    }
    val bodies = localConversationBodies(ids)
    val rows = index.map { row ->
        if (!needs(row)) row else row.copy(records = row.records.map { it.copy(body = bodies.getValue(version(it))) })
    }
    rows to headers.keys.toHashSet()
}
