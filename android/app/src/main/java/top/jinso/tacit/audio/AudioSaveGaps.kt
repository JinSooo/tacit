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

    fun load() {
        if (loaded) return
        val previous = runCatching {
            read()?.let { text -> JSONArray(text).objects().map { AudioSaveGap(it.getLong("from"), it.getLong("to")) } }
        }.getOrElse { return }.orEmpty()
        loaded = true
        pending = merge(previous + pending)
        flush()
    }

    fun failed(start: Long, end: Long) {
        load()
        update(merge(pending + AudioSaveGap(start, end)))
    }

    /** An interrupted commit may leave only part of a previously reported interval missing. */
    fun restored(start: Long, end: Long) {
        load()
        if (end <= start || pending.none { it.start < end && it.end > start }) return
        update(pending.flatMap { gap ->
            if (gap.end <= start || gap.start >= end) listOf(gap)
            else listOfNotNull(
                if (gap.start < start) AudioSaveGap(gap.start, start) else null,
                if (gap.end > end) AudioSaveGap(end, gap.end) else null,
            )
        }.takeLast(64))
    }

    /** Don't acknowledge an additional failure that arrived while the user was reading the notice. */
    fun dismiss(seen: List<AudioSaveGap>) {
        update(pending.filterNot { it in seen })
    }

    fun forget(from: Long, until: Long) {
        load()
        update(pending.filterNot { it.start < until && it.end > from })
    }

    fun clear() {
        loaded = true
        pending = emptyList()
        dirty = true
        flush()
    }

    /** A full volume may reject even this tiny marker. Keep it in memory and retry after the next save. */
    fun flush() {
        if (!dirty) return
        if (!loaded) { load(); return }
        val text = pending.takeIf { it.isNotEmpty() }?.let { list ->
            JSONArray(list.map { JSONObject().put("from", it.start).put("to", it.end) }).toString()
        }
        if (runCatching { write(text) }.isSuccess) dirty = false
    }

    private fun update(gaps: List<AudioSaveGap>) {
        if (gaps == pending) return
        pending = gaps
        dirty = true
        flush()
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
