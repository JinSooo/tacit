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
    /** What the home page read last, so coming back to it shows the same list in the same place. */
    internal var recorded by mutableStateOf<RecordedConversations?>(null)
}

internal data class RecordedConversations(
    val speakers: List<AudioSpeaker>, val macVoice: Boolean,
    val rows: List<AudioConversationRow>, val summaries: Map<String, ConversationSummary>,
    val hasRecordedSpeech: Boolean,
)
