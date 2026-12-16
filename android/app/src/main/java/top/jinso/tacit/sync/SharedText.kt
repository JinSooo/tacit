package top.jinso.tacit.sync

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.optionalString
import java.time.LocalDate

/** since advances only when every page in a frozen batch has been saved. */
internal data class TextScan(
    val cursor: String? = null, val since: Long = 0, val before: String? = null, val daysDone: Boolean = false,
)

internal interface SharedTextDisk {
    fun scan(owner: String): TextScan
    fun checkpoint(owner: String, scan: TextScan)
    fun shared(owner: String, ids: Set<String>): Set<String>
    fun versions(owner: String, ids: Set<String>): Map<String, String>
    fun withdrawn(owner: String): Set<String>
    fun retryShared(owner: String, ids: Set<String>)
    fun promote(owner: String, ids: Set<String>)
    fun archivedDays(owner: String): Map<LocalDate, JSONObject>
    fun updateDays(owner: String, rows: Map<LocalDate, JSONObject?>)
}

/**
 * Uses only an advertised direct channel. The recent projection and its withdrawals always run first.
 * A list entry identifies a version, never grants permission to cache text. Check records.get too.
 */
internal suspend fun backfillSharedText(
    cache: TimelineCache, snapshot: TimelineOriginalSnapshot, direct: TimelineRequest, reads: Mutex,
    localDevice: String, isCurrent: () -> Boolean, pageBudget: Int = 8,
    onUnavailable: (Set<String>) -> Unit = {},
) {
    fun current() = isCurrent() && snapshot == cache.originalSnapshot(snapshot.owner, TimelineOriginalAccess.DETAIL)
    suspend fun request(op: String, body: JSONObject) = reads.withLock {
        if (!current()) throw OriginalPrefetchStopped()
        direct(op, body).also { if (!current()) throw OriginalPrefetchStopped() }
    }
    suspend fun history(kind: String, args: JSONObject) =
        request("history.shared", args.put("epoch", snapshot.epoch).put("kind", kind))
    suspend fun fetch(ids: Set<String>, rememberFailure: Boolean = false) {
        for (batch in ids.chunked(TIMELINE_ORIGINAL_BATCH)) {
            val roots = batch.toSet()
            val records = try {
                val rows = readTimelineOriginals(roots, archiveForDevice = localDevice, send = ::request)
                if (rows.any { it.cacheable && it.bodyTruncated }) throw OriginalPrefetchStopped()
                if (!current() || !cache.saveSharedText(snapshot, roots, rows)) throw OriginalPrefetchStopped()
                rows
            } catch (error: Exception) {
                if (rememberFailure) cache.retryShared(snapshot, roots)
                throw error
            }
            // A withdrawal alone can mean an ordinary edit. Absence from a complete, current
            // records.get response (not a failed or truncated page) confirms loss of access.
            val missing = roots - records.map { it.id }.toSet()
            if (missing.isNotEmpty() && current()) onUnavailable(missing)
        }
    }
    suspend fun days(before: String?, refresh: Set<LocalDate> = emptySet()): String? {
        val position = cache.cursor
        val args = JSONObject().put("before", before)
        if (refresh.isNotEmpty()) args.put("dates", JSONArray(refresh.map { it.toString() }))
        val page = try {
            history("days", args)
        } catch (error: DeviceStatus) {
            // Several separately requested days can exceed one response together. Keep the
            // original checkpoint until each smaller request has made it to the encrypted store.
            if (error.status != 413 || refresh.size <= 1) throw error
            for (date in refresh) days(null, setOf(date))
            return null
        }
        val rows = page.getJSONArray("days").objects()
        if (!cache.saveArchivedDays(snapshot, position, rows, refresh)) throw OriginalPrefetchStopped()
        return page.optionalString("next_cursor")?.also { check(before == null || it < before) }
    }
    if (!current()) return
    try {
        fetch(cache.withdrawnText(snapshot))
        val repairs = cache.archivedRepairs(snapshot).take(4 * pageBudget).toMutableSet()
        var scan = cache.textScan(snapshot) ?: return
        // Recent text first. Interleave old days so even a long initial download becomes useful offline.
        var moreRecords = true
        for (index in 0 until pageBudget) {
            if (moreRecords) {
                val page = history("records", JSONObject().put("limit", 200)
                    .put("since", scan.since).put("cursor", scan.cursor))
                val rows = page.getJSONArray("records").objects()
                val versions = rows.filter { it.canArchiveOriginal(localDevice) }
                    .associate { it.getString("id") to it.getString("version_id") }
                val cursor = page.optionalString("next_cursor")
                val through = page.integer("through")
                check(through >= scan.since && (cursor == null || cursor != scan.cursor))
                // Only the first page after a completed scan has no pending checkpoint if interrupted.
                val wasComplete = scan.daysDone && scan.cursor == null
                fetch(cache.missingSharedText(snapshot, versions) ?: return, rememberFailure = wasComplete)
                // An interrupted import may appear both in the repair list and in this page.
                if (scan.since > 0) {
                    val before = cache.historyBefore()
                    rows.map { LocalDate.parse(it.getString("date")) }.filterTo(repairs) { it < before }
                }
                for (batch in repairs.chunked(4)) {
                    val dates = batch.toSet()
                    try {
                        days(null, dates)
                    } catch (error: Exception) {
                        if (wasComplete) cache.retryArchivedDays(snapshot, dates)
                        throw error
                    }
                }
                repairs.clear()
                moreRecords = cursor != null
                // A previously empty computer and a never-scanned one both have since == 0.
                // The first import into the former needs a fresh pass over the newly created days.
                val firstImport = scan.since == 0L && scan.cursor == null && rows.isNotEmpty()
                val next = scan.copy(cursor = cursor, since = if (moreRecords) scan.since else through,
                    daysDone = scan.daysDone && !firstImport)
                if (!cache.checkpointText(snapshot, next, scan)) return
                scan = next
            }
            if (!scan.daysDone) {
                val before = days(scan.before ?: cache.historyBefore().toString())
                scan = scan.copy(before = before, daysDone = before == null)
                if (!cache.checkpointText(snapshot, scan)) return
            }
            if (!moreRecords && scan.daysDone) return
        }
    } catch (_: OriginalPrefetchStopped) {
        // A new owner, withdrawal, reset, or foreground connection took over.
    }
}

/** Never copy back a transcript owned by this phone. Check the authenticated get reply again before saving. */
internal fun JSONObject.canArchiveOriginal(localDevice: String?): Boolean {
    if (!getString("source").startsWith("android.")) return true
    return localDevice != null && optionalString("device")?.let { it.isNotBlank() && it != localDevice } == true
}
