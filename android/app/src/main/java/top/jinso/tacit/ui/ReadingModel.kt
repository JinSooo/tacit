package top.jinso.tacit.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import top.jinso.tacit.audio.AudioSpeaker
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationSummary

/** What is open on top of the tabs; kept in memory, never in the persisted instance-state Bundle. */
class ReadingModel : ViewModel() {
    var detail by mutableStateOf<HistoryRecord?>(null)
    var conversation by mutableStateOf<List<HistoryRecord>>(emptyList())
    internal var search by mutableStateOf<ConversationSearchState?>(null)
    internal var searchTarget by mutableStateOf<ConversationSearchTarget?>(null)
    /** 展开着的零碎内容折叠行，键里带着日期；换天时只留当天的。 */
    internal var openFolds by mutableStateOf<Set<String>>(emptySet())
    internal var organizeSession by mutableStateOf<OrganizeNowSession?>(null)
    /** What the home page read last, so coming back to it shows the same list in the same place. */
    internal var recorded by mutableStateOf<RecordedConversations?>(null)
}

internal data class RecordedConversations(
    val speakers: List<AudioSpeaker>, val hasLocalVoice: Boolean,
    val rows: List<AudioConversationRow>, val summaries: Map<String, ConversationSummary>,
    val hasRecordedSpeech: Boolean, val localRootIds: Set<String>, val activityDescriptions: Map<String, String>,
) {
    /** Withdraws the last displayed rows even if cleanup temporarily prevents a fresh read. */
    fun withoutActivityRecords(ids: Set<String>): RecordedConversations {
        val affected = rows.filter { row -> row.records.any { it.id in ids } }.mapTo(mutableSetOf()) { it.key }
        return copy(
            rows = rows.filterNot { it.key in affected },
            summaries = summaries - affected,
            localRootIds = localRootIds - ids,
            activityDescriptions = activityDescriptions - affected,
        )
    }
}
