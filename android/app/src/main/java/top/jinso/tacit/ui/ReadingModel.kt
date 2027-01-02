package top.jinso.tacit.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import top.jinso.tacit.audio.AudioSpeaker
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationSummary

/** Only a local anchor survives process death. Never save records, queries or draft edits. */
class ReadingModel(private val saved: SavedStateHandle = SavedStateHandle()) : ViewModel() {
    private var pendingAnchor = saved.get<String>("conversationAnchor")
    internal val restoringRecordId get() = pendingAnchor?.substringAfter(':')

    internal fun restoreConversation(rows: List<AudioConversationRow>, hidden: Set<String>) {
        val anchor = pendingAnchor ?: return
        val row = rows.singleOrNull { it.records.firstOrNull()?.anchor() == anchor }
        conversation = row?.records?.takeIf { records -> records.none { it.id in hidden } }.orEmpty()
    }

    private fun HistoryRecord.anchor() = "$sensitivity:$id"

    var detail by mutableStateOf<HistoryRecord?>(null)
    internal var mediaSession by mutableStateOf<MediaSession?>(null)
        private set
    internal var media: MediaTarget?
        get() = mediaSession?.target
        set(target) {
            if (target != media) mediaSession = target?.let(::MediaSession)
        }
    internal var deletedDetail by mutableStateOf<String?>(null)
        private set
    private var openConversation by mutableStateOf<List<HistoryRecord>>(emptyList())
    internal var segmentSession by mutableStateOf<SegmentDeleteSession?>(null)
    internal fun recordDeleted(id: String, affected: Set<String>) {
        // The outgoing page can keep its last snapshot for the duration of the transition.
        deletedDetail = id
        if (detail?.id == id) detail = null
        if (conversation.any { it.id == id }) conversation = conversation.filterNot { it.id == id }
        if (conversation.isEmpty() || searchTarget?.recordId in affected) searchTarget = null
        search?.withdraw(affected)
        // Removing an edit withdraws the displayed version, but the original is still local.
        recorded = recorded?.withoutActivityRecords(affected, removedRoots = setOf(id))
    }

    internal fun withdrawSegment(ids: Set<String>) {
        if (ids.isEmpty()) return
        search?.withdraw(ids)
        if (detail?.id in ids) detail = null
        if (conversation.any { it.id in ids }) {
            transcriptEdits.cancel()
            conversation = emptyList()
            searchTarget = null
        }
        recorded = recorded?.withoutActivityRecords(ids)
    }

    internal var transcriptEdits = TranscriptEdits()
        private set
    var conversation: List<HistoryRecord>
        get() = openConversation
        set(records) {
            // A rotation keeps the reading model. Leaving the page or removing a record
            // drops the draft and its revision without writing either into saved state.
            if (records.map { it.id } != openConversation.map { it.id }) transcriptEdits = TranscriptEdits()
            pendingAnchor = null
            saved["conversationAnchor"] = records.firstOrNull()?.anchor()
            openConversation = records
        }
    internal var search by mutableStateOf<ConversationSearchState?>(null)
    internal var searchTarget by mutableStateOf<ConversationSearchTarget?>(null)
    /** 展开着的零碎内容折叠行，键里带着日期；换天时只留当天的。 */
    internal var openFolds by mutableStateOf<Set<String>>(emptySet())
    internal var organizeSession by mutableStateOf<OrganizeNowSession?>(null)
    /** What the home page read last, so coming back to it shows the same list in the same place. */
    internal var recorded by mutableStateOf<RecordedConversations?>(null)
}

internal class TranscriptEdits {
    val line = mutableStateOf<ConversationLineDraft?>(null)
    val name = mutableStateOf<ConversationAliasDraft?>(null)
    val active get() = line.value != null || name.value != null
    fun cancel() {
        line.value = null
        name.value = null
    }
}

internal data class RecordedConversations(
    val speakers: List<AudioSpeaker>, val hasLocalVoice: Boolean,
    val rows: List<AudioConversationRow>, val summaries: Map<String, ConversationSummary>,
    val hasRecordedSpeech: Boolean, val localRootIds: Set<String>, val activityDescriptions: Map<String, String>,
    val oldestUnprocessedCapture: Long? = null,
    val conversationDeletePending: Boolean = false,
    val window: RecordingWindow? = null,
) {
    /** Withdraws the last displayed rows even if cleanup temporarily prevents a fresh read. */
    fun withoutActivityRecords(ids: Set<String>, removedRoots: Set<String> = ids): RecordedConversations {
        val affected = rows.filter { row -> row.records.any { it.id in ids } }.mapTo(mutableSetOf()) { it.key }
        return copy(
            rows = rows.filterNot { it.key in affected },
            summaries = (summaries - affected).filterValues { summary -> summary.recordIds.none { it in ids } },
            localRootIds = localRootIds - removedRoots,
            activityDescriptions = activityDescriptions - affected,
        )
    }
}
