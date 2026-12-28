package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject

/** Only times. The list is local, encrypted with the recording key, never part of a transcript or diagnostics. */
internal data class AudioSaveGap(val start: Long, val end: Long) {
    init { require(end > start) }
}

internal class RecordingStorageFull : Exception()

/** Wait on the recorder thread. A wakeup never carries the authority to start a microphone. */
internal fun awaitRecordingStorage(wanted: () -> Boolean, hasCapacity: () -> Boolean, wait: () -> Unit): Boolean {
    while (wanted()) {
        if (hasCapacity()) return wanted()
        wait()
    }
    return false
}

/** Mutations run under the audio lock. Reading a notice on the UI thread never opens the store. */
internal class AudioSaveGaps(
    private val read: () -> String?,
    private val write: (String?) -> Unit,
) {
    @Volatile var pending: List<AudioSaveGap> = emptyList()
        private set
    private var loaded = false
    private var dirty = false
    val persisted get() = loaded && !dirty
    // During an outage pending describes only the new failures. Apply repairs to
    // those immediately, and to the old file once, before merging the two.
    private val beforeLoad = ArrayList<Removal>()

    private data class Removal(val from: Long, val until: Long, val restored: Boolean) {
        fun apply(gaps: List<AudioSaveGap>): List<AudioSaveGap> {
            if (until <= from || gaps.none { it.start < until && it.end > from }) return gaps
            if (!restored) return gaps.filterNot { it.start < until && it.end > from }
            return gaps.flatMap { gap ->
                if (gap.end <= from || gap.start >= until) listOf(gap)
                else listOfNotNull(
                    if (gap.start < from) AudioSaveGap(gap.start, from) else null,
                    if (gap.end > until) AudioSaveGap(until, gap.end) else null,
                )
            }.takeLast(64)
        }
    }

    fun load() {
        if (loaded) return
        val previous = runCatching {
            read()?.let { text -> JSONArray(text).objects().map { AudioSaveGap(it.getLong("from"), it.getLong("to")) } }
        }.getOrElse { return }.orEmpty()
        loaded = true
        val repaired = beforeLoad.fold(previous) { gaps, removal -> removal.apply(gaps) }
        beforeLoad.clear()
        pending = merge(repaired + pending)
        dirty = dirty || repaired != previous
        flush()
    }

    fun failed(start: Long, end: Long) {
        load()
        update(merge(pending + AudioSaveGap(start, end)))
    }

    /** An interrupted commit may leave only part of a previously reported interval missing. */
    fun restored(start: Long, end: Long) {
        remove(Removal(start, end, restored = true))
    }

    /** Don't acknowledge an additional failure that arrived while the user was reading the notice. */
    fun dismiss(seen: List<AudioSaveGap>) {
        update(pending.filterNot { it in seen })
    }

    /** Explicit cleanup may acknowledge only a durable removal. Routine expiry can retry. */
    fun forget(from: Long, until: Long): Boolean {
        remove(Removal(from, until, restored = false))
        return persisted
    }

    private fun remove(removal: Removal) {
        load()
        if (!loaded) {
            // Repeated retention sweeps while offline need only the furthest cutoff.
            val last = beforeLoad.lastOrNull()
            if (last != null && !last.restored && !removal.restored && last.from == removal.from) {
                beforeLoad[beforeLoad.lastIndex] = last.copy(until = maxOf(last.until, removal.until))
            } else if (last != removal) beforeLoad += removal
        }
        update(removal.apply(pending))
    }

    /** The committed clear owns the old files. Its inventory, not a delayed flush of
     * this in-memory list, decides which copy can be removed after a restart. */
    fun clearedByIndex() {
        beforeLoad.clear()
        loaded = true
        pending = emptyList()
        dirty = false
    }

    /** A full volume may reject even this tiny marker. Keep it in memory and retry after the next save. */
    fun flush() {
        if (!loaded) { load(); return }
        if (!dirty) return
        val text = pending.takeIf { it.isNotEmpty() }?.let { list ->
            JSONArray(list.map { JSONObject().put("from", it.start).put("to", it.end) }).toString()
        }
        if (runCatching { write(text) }.isSuccess) dirty = false
    }

    private fun update(gaps: List<AudioSaveGap>) {
        if (gaps != pending) {
            pending = gaps
            dirty = true
        }
        if (loaded && dirty) flush()
    }

    private fun merge(gaps: List<AudioSaveGap>): List<AudioSaveGap> {
        val result = mutableListOf<AudioSaveGap>()
        for (gap in gaps.sortedBy { it.start }) {
            val last = result.lastOrNull()
            if (last != null && gap.start <= last.end)
                result[result.lastIndex] = AudioSaveGap(last.start, maxOf(gap.end, last.end))
            else result += gap
        }
        return result.takeLast(64)
    }
}
