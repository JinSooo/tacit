package top.jinso.tacit.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.AudioSpeaker
import top.jinso.tacit.data.Vault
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

/** Home and an open shared detail use the same current rows, including local corrections and deletions. */
@Composable
internal fun rememberRecordedConversations(
    app: TacitApp, vault: Vault?, reading: ReadingModel, resumed: Int, active: Boolean,
): Pair<Boolean, () -> Unit> {
    val audio = remember(app) { AudioController(app) }
    val owner = LocalActivity.current as? LifecycleOwner
    var failed by remember { mutableStateOf(false) }
    val retry = remember { AudioPageReadRetry() }
    LaunchedEffect(vault, owner, resumed, active) {
        if (vault == null || !active) return@LaunchedEffect
        owner?.lifecycle?.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            merge(audio.changes, vault.changes).collectLatest {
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
                                recordedConversations(vault, emptyList(), hasLocalVoice = false, scenes, hasRecordedSpeech = false)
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
                            page.scenes.any { it.audioAvailable }).copy(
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
    hasRecordedSpeech: Boolean,
): RecordedConversations = synchronized(vault) {
    val text = vault.localActivityText()
    val rows = phoneConversationRows(scenes, text)
    val written = vault.summaries().indexByConversationRoot()
    val excluded = vault.summaryExclusions(text.keys)
    val summaries = rows.mapNotNull { row ->
        row.phoneSummary(written, excluded)?.let { row.key to it }
    }.toMap()
    val descriptions = localActivityDescriptions(rows, vault.localActivityDescriptions())
    RecordedConversations(speakers, hasLocalVoice, rows, summaries, hasRecordedSpeech, text.keys, descriptions)
}
