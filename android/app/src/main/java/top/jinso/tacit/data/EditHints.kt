package top.jinso.tacit.data

import androidx.compose.runtime.mutableStateMapOf

/** One instance per app process. Each hint stays available throughout its third showing run. */
internal class EditHints(private val read: (String) -> Int, private val write: (String, Int) -> Unit) {
    enum class Kind(val key: String) {
        TIMELINE("hint.timeline_edit"),
        CONVERSATION("hint.conversation_edit"),
    }

    private val completed = mutableStateMapOf<Kind, Boolean>()
    private val seenThisRun = mutableSetOf<Kind>()
    private val priorViews = Kind.entries.associateWith { read(it.key) }

    fun shouldShow(kind: Kind, hasContent: Boolean): Boolean =
        hasContent && completed[kind] != true && priorViews.getValue(kind) in 0 until VIEW_LIMIT

    fun recordAppearance(kind: Kind, visible: Boolean) {
        if (visible && shouldShow(kind, hasContent = true) && seenThisRun.add(kind)) {
            write(kind.key, priorViews.getValue(kind) + 1)
        }
    }

    fun recordAction(kind: Kind, completed: Boolean) {
        if (!completed || this.completed[kind] == true) return
        write(kind.key, COMPLETED)
        this.completed[kind] = true
    }

    private companion object {
        const val VIEW_LIMIT = 3
        const val COMPLETED = -1
    }
}
