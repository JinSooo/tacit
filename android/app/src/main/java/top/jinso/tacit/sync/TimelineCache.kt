package top.jinso.tacit.sync

import top.jinso.tacit.core.optionalString
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import top.jinso.tacit.data.ReclaimedSpace
import top.jinso.tacit.data.atomicCopyPaths
import top.jinso.tacit.data.reclaimFiles
import top.jinso.tacit.data.storedBytes

internal data class TimelineItem(
    val id: String, val start: Instant, val title: String, val description: String,
    val sources: List<String>, val devices: Set<String>, val recordIds: Set<String>,
    /** 还没被模型整理的草稿段，列表上用空心点，和 Mac 一致。 */
    val draft: Boolean = false,
    val end: Instant? = null, val activeSeconds: Double = 0.0,
    /** 那天过完才补写的草稿，等下次整理写进那天，不随那天结束失效。 */
    val late: Boolean = false,
    /** 模型说这段没有具体行动、结果或决定；缺省按普通段（共用样例 schema/fixtures/timeline-quiet-focus.json）。 */
    val quiet: Boolean = false,
    /** 规则生成的专注块（kind = "focus"），没经过模型。 */
    val focus: Boolean = false,
    val threadId: String? = null,
    val activeUntil: Instant? = null,
    val citedAnswer: Instant? = null,
    val readingGroup: String? = null,
    /** Retain the already supplied spans for drawing. Null is a legacy day, empty is explicitly no presence. */
    val activeIntervals: List<TimelineDayRange>? = null,
) {
    /** A conversation no model has titled yet. The computer sends this one placeholder in every language. */
    val untitled get() = draft && title == "一场对话"
    /** In a list its quote is the title, so a day never reads as a column of the same one (schema/fixtures/day-drafts.json). */
    val quotedTitle get() = description.takeIf { untitled && it.isNotBlank() }
}

/** "android", "mac" or "win". The phone's own id differs from the one its computer gave it, so ids can't be compared. */
internal fun deviceKind(id: String): String = id.substringBefore('-')

internal fun TimelineItem.matchesDevice(kind: String?): Boolean =
    kind == null || devices.isEmpty() || devices.any { deviceKind(it) == kind }

internal data class TimelineDay(
    val overview: String?, val items: List<TimelineItem>, val drafts: List<TimelineItem>,
    val range: TimelineDayRange?, val draftRange: TimelineDayRange? = range,
    /** Where the computer's polishing has reached on this day; the catch-up rule compares against it. */
    val cutoff: Instant? = null,
    /** The hub wrote this overview when the day closed, so it may show before the phone's own day ends. */
    val overviewClosed: Boolean = false,
)

internal data class TimelineSnapshot(
    val days: Map<LocalDate, TimelineDay> = emptyMap(),
    val invalidation: Long = 0,
    val lastSync: Long = 0,
    val refreshFailedAt: Long? = null,
) {
    fun staleSync(day: LocalDate, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): Instant? {
        if (refreshFailedAt == null || day != now.atZone(zone).toLocalDate() ||
            lastSync == 0L || now.toEpochMilli() - lastSync <= 60 * 60_000L) return null
        val range = day.timelineRange(zone)
        return Instant.ofEpochMilli(lastSync).takeIf {
            days.any { (canonicalDate, cached) ->
                cached.range?.overlaps(range) ?: (day == canonicalDate || cached.items.any { it.start in range })
            }
        }
    }
}
internal data class ProjectionCursor(val epoch: Long = 0, val seq: Long = 0) {
    fun pullBody() = JSONObject().put("cursor", seq).apply {
        if (epoch > 0) put("epoch", epoch)
        if (seq == 0L) put("window_days", TIMELINE_DAYS)
    }

    fun ackBody() = JSONObject().put("epoch", epoch).put("cursor", seq)
}

private const val TIMELINE_DAYS = 30
internal fun JSONArray.objects() = (0 until length()).map(::getJSONObject)

internal fun List<JSONObject>.items(draft: Boolean = false): List<TimelineItem> = map { item ->
    val start = OffsetDateTime.parse(item.getString("t_start")).toInstant()
    val intervals = item.optJSONArray("active_intervals")?.let { spans ->
        (0 until spans.length()).mapNotNull { index ->
            val span = spans.optJSONObject(index) ?: return@mapNotNull null
            val from = span.offsetTime("start")?.toInstant() ?: return@mapNotNull null
            val to = span.offsetTime("end")?.toInstant() ?: return@mapNotNull null
            TimelineDayRange(from, to).ordered()
        }
    }
    TimelineItem(
        item.getString("id"), start,
        item.getString("title"), (item.optionalString("description") ?: item.optionalString("excerpt")).orEmpty(),
        item.optJSONArray("sources")?.strings().orEmpty(), item.optJSONArray("devices")?.strings().orEmpty().toSet(),
        item.optJSONArray("record_ids")?.strings().orEmpty().toSet(), draft,
        item.offsetTime("t_end")?.toInstant(), item.optDouble("active_seconds", 0.0), item.optBoolean("late"),
        item.optBoolean("quiet"), item.optString("kind") == "focus",
        (item.opt("thread_id") as? String)?.takeIf { it.isNotBlank() },
        intervals?.let { it.maxOfOrNull(TimelineDayRange::end) ?: start },
        item.optJSONArray("evidence")?.latestTime { ref ->
            if (ref.optString("source").endsWith(".session")) ref.offsetTime("at")?.toInstant() else null
        },
        item.optionalString("reading_group")?.takeIf { it.isNotBlank() },
        intervals,
    )
}

private inline fun JSONArray.latestTime(read: (JSONObject) -> Instant?): Instant? =
    (0 until length()).mapNotNull { optJSONObject(it)?.let(read) }.maxOrNull()

private fun JSONObject.offsetTime(key: String): OffsetDateTime? =
    (opt(key) as? String)?.let { runCatching { OffsetDateTime.parse(it) }.getOrNull() }

private fun TimelineDayRange.ordered() = takeIf { start < end }

private val legacyZones by lazy { ZoneId.getAvailableZoneIds().map(ZoneId::of).distinctBy { it.rules } }

private fun legacyRanges(date: LocalDate, items: List<JSONObject>): Set<TimelineDayRange> {
    val nextMidnight = date.plusDays(1).atStartOfDay()
    val times = items.flatMap { item -> listOfNotNull(item.offsetTime("t_start"), item.offsetTime("t_end")) }
        .filter { it.toLocalDate() == date || it.toLocalDateTime() == nextMidnight }.distinct()
    val offset = times.firstOrNull()?.offset ?: return emptySet()
    // The same observed offset can come from a fixed zone or a day with a clock change.
    return (legacyZones.asSequence() + offset).filter { zone ->
        times.all { zone.rules.getOffset(it.toInstant()) == it.offset }
    }.map { date.timelineRange(it) }.toSet()
}

private class CachedDay(private val date: LocalDate, val data: JSONObject) {
    private val detail = data.optJSONObject("detail")
    val day: TimelineDay

    init {
        val items = detail?.optJSONArray("items")?.objects().orEmpty()
        val drafts = data.optJSONArray("drafts")?.objects().orEmpty()
        val explicit = data.offsetTime("day_start")?.let { start ->
            data.offsetTime("day_end")?.let { end -> TimelineDayRange(start.toInstant(), end.toInstant()).ordered() }
        }
        val legacy = if (explicit == null) legacyRanges(date, items + drafts) else emptySet()
        val range = explicit ?: legacy.singleOrNull()
        // Drafts may only be shown while every plausible canonical day is still active.
        val draftRange = range ?: legacy.takeIf { it.isNotEmpty() }?.let { ranges ->
            TimelineDayRange(ranges.maxOf { it.start }, ranges.minOf { it.end }).ordered()
        }
        day = TimelineDay(detail?.optionalString("summary") ?: data.optionalString("brief"),
            items.items(), drafts.items(draft = true), range, draftRange, detail?.offsetTime("cutoff")?.toInstant(),
            overviewClosed = detail?.optBoolean("overview_closed") == true)
    }
    val originalIds = (day.items + day.drafts).flatMap { it.recordIds }.toSet()
    val references = originalIds +
        detail?.optJSONArray("omitted_record_ids")?.strings().orEmpty()

    fun withdraw(ids: Set<String>): CachedDay {
        if (if (ids.size < references.size) ids.none(references::contains) else references.none(ids::contains)) return this
        fun keep(items: JSONArray?) = JSONArray(items?.objects().orEmpty().filter { item ->
            item.optJSONArray("record_ids")?.strings().orEmpty().none { it in ids }
        })
        val updated = JSONObject(data.toString()).apply {
            remove("brief")
            put("drafts", keep(optJSONArray("drafts")))
            optJSONObject("detail")?.apply {
                remove("summary")
                put("items", keep(optJSONArray("items")))
                put("omitted_record_ids", JSONArray(optJSONArray("omitted_record_ids")?.strings().orEmpty() - ids))
            }
        }
        return CachedDay(date, updated)
    }
}

internal interface TimelineDisk {
    fun read(owner: String): JSONObject?
    fun write(owner: String, state: JSONObject)
    fun compact(owner: String) {}
    fun clear()
    fun storedBytes(): Long
    fun discard(): ReclaimedSpace
}

internal data class TimelineCacheUsage(val bytes: Long, val canClear: Boolean)

/** One atomic encrypted snapshot commits the day edits and cursor together before the hub is acknowledged. */
internal class EncryptedTimelineDisk(context: Context) : TimelineDisk {
    private val file = AtomicFile(File(context.noBackupFilesDir, "timeline.cache"))

    override fun read(owner: String): JSONObject? = payload(owner)?.let(TimelinePacking::decode)

    private fun payload(owner: String): ByteArray? {
        val data = try { file.readFully() } catch (_: FileNotFoundException) { return null }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, timelineKey("tacit.timeline.v1", create = false), GCMParameterSpec(128, data.copyOfRange(0, 12)))
        cipher.updateAAD(owner.toByteArray())
        return cipher.doFinal(data, 12, data.size - 12)
    }

    override fun write(owner: String, state: JSONObject) = store(owner, TimelinePacking.encode(state))

    override fun compact(owner: String) {
        val raw = payload(owner) ?: return
        if (raw.first() == 0.toByte()) return
        val packed = TimelinePacking.pack(raw)
        if (packed.size >= raw.size) return
        check(TimelinePacking.unpack(packed).contentEquals(raw))
        store(owner, packed)
    }

    private fun store(owner: String, payload: ByteArray) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, timelineKey("tacit.timeline.v1", create = true))
        cipher.updateAAD(owner.toByteArray())
        val data = cipher.iv + cipher.doFinal(payload)
        val output = file.startWrite()
        try {
            output.write(data)
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }

    override fun clear() { file.delete() }

    override fun storedBytes(): Long = atomicCopyPaths(file.baseFile).sumOf { it.storedBytes() }

    override fun discard(): ReclaimedSpace = reclaimFiles(atomicCopyPaths(file.baseFile))

}

internal fun timelineKey(alias: String, create: Boolean): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(alias, null) as? SecretKey)?.let { return it }
    check(create)
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        generateKey()
    }
}

/** Local deletes can withdraw cached text while the sync coordinator is waiting for the network. */
internal class TimelineCache(
    private val disk: TimelineDisk,
    private val deletedRecords: (Set<String>) -> Set<String> = { emptySet() },
    private val zone: () -> ZoneId = ZoneId::systemDefault,
    private val originals: TimelineOriginalDisk? = null,
    private val today: () -> LocalDate = { LocalDate.now(zone()) },
) {
    private var owner: String? = null
    private var bound = false
    private var lastSync = 0L
    private var refreshFailedAt: Long? = null
    private var days = emptyMap<LocalDate, CachedDay>()
    private var fullHistory = false
    private var archived = emptySet<LocalDate>()
    private var repairDays = emptySet<LocalDate>()
    var cursor = ProjectionCursor()
        private set
    private val mutable = MutableStateFlow(TimelineSnapshot())
    val snapshots = mutable.asStateFlow()

    // A background fetch does not advance the timeline cursor. Wake offline search independently.
    private val originalChanges = MutableStateFlow(0L)
    val originalRevision = originalChanges.asStateFlow()
    private val removedOriginals = MutableStateFlow(0L)
    val originalWithdrawal = removedOriginals.asStateFlow()
    // The last page may only advance a checkpoint. It must not restart a text search.
    private val incompleteOwner = MutableStateFlow<String?>(null)
    val pendingHistory = incompleteOwner.asStateFlow()

    private var retired = false
    private var originalsBlocked = false
    // Only for background prefetch within the current original snapshot.
    private val unstoredPrefetchReplies = mutableSetOf<String>()

    @Synchronized fun originalSnapshot(device: String, access: TimelineOriginalAccess, pinnedVersion: String? = null): TimelineOriginalSnapshot? =
        if (access == TimelineOriginalAccess.DETAIL && pinnedVersion == null && !retired && !originalsBlocked &&
            owner == device && cursor.epoch != 0L) TimelineOriginalSnapshot(device, cursor.epoch, snapshots.value.invalidation)
        else null

    @Synchronized fun readOriginals(device: String, ids: Set<String>, access: TimelineOriginalAccess): List<TimelineOriginal> {
        if (originalSnapshot(device, access) == null) return emptyList()
        val window = oldest()
        return try {
            val disk = originals ?: return emptyList()
            val deleted = deletedRecords(ids)
            if (deleted.isNotEmpty()) disk.remove(device, deleted)
            val allowed = ids - deleted
            val shared = disk.shared(device, allowed)
            disk.read(device, referencedOriginals(allowed - shared) + shared).filter { it.id in shared || it.retentionTime() >= window }
        } catch (_: Exception) {
            discardOriginals()
            emptyList()
        }
    }

    /** Keep whole records off the UI, and let a withdrawal interrupt a long search between disk reads. */
    suspend fun <T : Any> searchOriginals(
        device: String, phrase: String, exclude: Set<String>, more: suspend (Map<String, T>) -> Boolean = { true },
        match: (TimelineOriginal) -> T?,
    ): Map<String, T> {
        if (phrase.isBlank()) return emptyMap()
        fun snapshot() = originalSnapshot(device, TimelineOriginalAccess.DETAIL)
        val start = snapshot() ?: return emptyMap()
        val revision = removedOriginals.value
        fun current() = start == snapshot() && revision == removedOriginals.value
        val result = linkedMapOf<String, T>()
        var after: OriginalCursor? = null
        var published = 0
        val window = OriginalSearch.window(phrase)
        pages@ while (true) {
            currentCoroutineContext().ensureActive()
            val rows = synchronized(this) {
                if (!current()) return emptyMap()
                originals?.candidates(device, phrase, after) ?: return emptyMap()
            }
            val count = minOf(rows.size, window)
            for (offset in 0 until count step TIMELINE_ORIGINAL_BATCH) {
                currentCoroutineContext().ensureActive()
                val end = minOf(offset + TIMELINE_ORIGINAL_BATCH, count)
                val requested = rows.subList(offset, end).mapNotNullTo(linkedSetOf()) { it.id.takeUnless(exclude::contains) }
                val records = synchronized(this) {
                    if (!current()) return emptyMap()
                    readOriginals(device, requested, TimelineOriginalAccess.DETAIL).associateBy { it.id }
                }
                for (id in requested) {
                    currentCoroutineContext().ensureActive()
                    val record = records[id] ?: continue
                    match(record)?.let { result[id] = it }
                }
                if (!current()) return emptyMap()
                if (end < rows.size && result.size - published >= TIMELINE_ORIGINAL_BATCH) {
                    if (!more(result.toMap())) break@pages
                    published = result.size
                }
            }
            if (rows.size <= window) break
            after = rows[count - 1]
        }
        return if (current()) result else emptyMap()
    }

    @Synchronized fun saveOriginals(
        snapshot: TimelineOriginalSnapshot, ids: Set<String>, records: List<TimelineOriginal>, prefetched: Boolean = false,
    ) {
        if (snapshot != originalSnapshot(snapshot.owner, TimelineOriginalAccess.DETAIL)) return
        val window = oldest()
        try {
            val disk = originals ?: return
            // A foreground read can finish while the prefetch is paging through the same batch.
            val writable = if (prefetched) ids - disk.present(snapshot.owner, ids) else ids
            if (writable.isEmpty()) return
            val referenced = referencedOriginals(writable)
            val shared = disk.shared(snapshot.owner, writable)
            val eligible = records.filter { it.cacheable &&
                (it.id in shared || (it.id in referenced && it.retentionTime() >= window)) }
            val replaced = !prefetched && disk.present(snapshot.owner, writable).isNotEmpty()
            disk.replace(snapshot.owner, writable, eligible.map(TimelineOriginal::forCache))
            if (prefetched) unstoredPrefetchReplies.addAll(writable - eligible.map { it.id }.toSet())
            if (replaced) removedOriginals.value++
            originalChanges.value++
        } catch (_: Exception) {
            discardOriginals()
        }
    }

    private fun currentDisk(snapshot: TimelineOriginalSnapshot) =
        originals?.takeIf { snapshot == originalSnapshot(snapshot.owner, TimelineOriginalAccess.DETAIL) }

    @Synchronized fun sharedVersions(device: String, ids: Set<String>): Map<String, String> {
        val snapshot = originalSnapshot(device, TimelineOriginalAccess.DETAIL) ?: return emptyMap()
        return currentDisk(snapshot)?.versions(device, ids - deletedRecords(ids)).orEmpty()
    }

    @Synchronized fun textScan(snapshot: TimelineOriginalSnapshot) = currentDisk(snapshot)?.scan(snapshot.owner)

    private fun publishHistory(checkpoint: TextScan? = null) {
        val disk = originals
        incompleteOwner.value = owner?.takeIf { device ->
            if (!fullHistory || disk == null) return@takeIf false
            try {
                val scan = checkpoint ?: disk.scan(device)
                !scan.daysDone || scan.cursor != null || repairDays.isNotEmpty() || disk.withdrawn(device).isNotEmpty()
            } catch (_: Exception) {
                // A failed progress read must not discard the user's last good timeline.
                true
            }
        }
    }

    @Synchronized fun checkpointText(snapshot: TimelineOriginalSnapshot, scan: TextScan, previous: TextScan? = null): Boolean {
        val disk = currentDisk(snapshot) ?: return false
        // Repairing a withdrawal can finish a search without advancing either cursor.
        if (scan != previous) disk.checkpoint(snapshot.owner, scan)
        if (scan != previous || incompleteOwner.value != null) publishHistory(scan)
        return true
    }

    @Synchronized fun withdrawnText(snapshot: TimelineOriginalSnapshot) =
        currentDisk(snapshot)?.withdrawn(snapshot.owner).orEmpty()

    @Synchronized fun archivedRepairs(snapshot: TimelineOriginalSnapshot): Set<LocalDate> =
        if (currentDisk(snapshot) != null) repairDays else emptySet()

    @Synchronized fun retryArchivedDays(snapshot: TimelineOriginalSnapshot, dates: Set<LocalDate>) {
        if (currentDisk(snapshot) != null && fullHistory && !repairDays.containsAll(dates)) {
            commit(days, cursor, retry = dates)
        }
    }

    fun historyBefore() = today().minusDays(TIMELINE_DAYS - 1L)

    @Synchronized fun saveArchivedDays(
        snapshot: TimelineOriginalSnapshot, position: ProjectionCursor, rows: List<JSONObject>, refresh: Set<LocalDate>,
    ): Boolean {
        if (currentDisk(snapshot) == null || position != cursor) return false
        val next = days.toMutableMap()
        val oldest = oldest()
        for (date in refresh) if (date < historyBefore()) next.remove(date)
        for (row in rows) {
            val date = LocalDate.parse(row.getString("date"))
            val incoming = CachedDay(date, row)
            if (incoming.retained(date, oldest) && days.containsKey(date)) continue
            next[date] = incoming.withdraw(deletedRecords(incoming.references))
        }
        commit(next, cursor, enableHistory = true, repaired = refresh)
        return true
    }

    @Synchronized fun retryShared(snapshot: TimelineOriginalSnapshot, ids: Set<String>) {
        currentDisk(snapshot)?.retryShared(snapshot.owner, ids)
    }

    @Synchronized fun missingSharedText(snapshot: TimelineOriginalSnapshot, versions: Map<String, String>): Set<String>? {
        val disk = currentDisk(snapshot) ?: return null
        val allowed = versions.keys - deletedRecords(versions.keys)
        if (allowed.isEmpty()) return emptySet()
        // A versionless legacy preview or a truncated long session must never satisfy a full-text request.
        val stored = disk.versions(snapshot.owner, allowed)
        val same = allowed.filterTo(mutableSetOf()) { versions[it] == stored[it] }
        val promote = same - disk.shared(snapshot.owner, same)
        if (promote.isNotEmpty()) {
            disk.promote(snapshot.owner, promote)
            originalChanges.value++
        }
        val missing = allowed - same
        // An obsolete version must not be searchable if the connection fails between the header and the text.
        if (missing.isEmpty()) return missing
        if (fullHistory) incompleteOwner.value = snapshot.owner
        val stale = disk.present(snapshot.owner, missing)
        if (stale.isNotEmpty()) {
            disk.remove(snapshot.owner, stale)
            removedOriginals.value++
            originalChanges.value++
        }
        return missing
    }

    @Synchronized fun saveSharedText(
        snapshot: TimelineOriginalSnapshot, ids: Set<String>, records: List<TimelineOriginal>,
    ): Boolean {
        val disk = currentDisk(snapshot) ?: return false
        val localDeletes = deletedRecords(ids)
        val eligible = records.filter { it.id in ids && it.id !in localDeletes && it.cacheable &&
            !it.bodyTruncated && it.source != "manual.correction" }
        disk.replace(snapshot.owner, ids, eligible.map(TimelineOriginal::forCache), shared = true)
        if (eligible.isNotEmpty()) originalChanges.value++
        return true
    }

    @Synchronized fun missingOriginals(snapshot: TimelineOriginalSnapshot): List<String> {
        if (snapshot != originalSnapshot(snapshot.owner, TimelineOriginalAccess.DETAIL)) return emptyList()
        val disk = originals ?: return emptyList()
        val oldest = oldest()
        val recent = days.entries.sortedByDescending { it.key }
            .filter { (date, day) -> day.retained(date, oldest) }
            .flatMap { (_, cached) -> (cached.day.items + cached.day.drafts).sortedByDescending { it.start } }
        val ids = recent.filter { item -> item.devices.isEmpty() || item.devices.any { deviceKind(it) != "android" } }
            .flatMapTo(linkedSetOf()) { it.recordIds }
        ids.removeAll(unstoredPrefetchReplies)
        return try {
            (ids - disk.present(snapshot.owner, ids)).toList()
        } catch (_: Exception) {
            discardOriginals()
            emptyList()
        }
    }

    private fun referencedOriginals(ids: Set<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        if (ids.size == 1) {
            val id = ids.single()
            return if (days.values.any { id in it.originalIds }) ids else emptySet()
        }
        // Detail and prefetch batches are small. Skip unrelated days by probing their existing
        // sets, but keep the original timeline order when several requested records match.
        val found = linkedSetOf<String>()
        for (day in days.values) {
            val roots = day.originalIds
            if (ids.size < roots.size && ids.none(roots::contains)) continue
            roots.filterTo(found) { it in ids }
            if (found.size == ids.size) break
        }
        return found
    }

    private fun discardOriginals(): ReclaimedSpace {
        unstoredPrefetchReplies.clear()
        originalsBlocked = true
        incompleteOwner.value = owner.takeIf { fullHistory }
        removedOriginals.value++
        originalChanges.value++
        val reclaimed = originals?.discard() ?: ReclaimedSpace(0)
        val incomplete = reclaimed.incomplete || (originals?.storedBytes() ?: 0) > 0
        originalsBlocked = incomplete
        return reclaimed.copy(incomplete = incomplete)
    }

    private fun removeOriginals(ids: Set<String>) {
        if (ids.isEmpty()) return
        owner?.let { device ->
            try {
                if (originalsBlocked) check(!discardOriginals().incomplete)
                originals?.remove(device, ids)
                removedOriginals.value++
                originalChanges.value++
            } catch (_: Exception) {
                check(!discardOriginals().incomplete)
            }
        }
    }

    /** A new generation must use a new cache instance. Never let an in-flight old page fill it. */
    @Synchronized fun retireForSegmentDelete() {
        retired = true
        clearMemory()
        check(!discardFiles().incomplete && disk.storedBytes() == 0L)
    }

    /** The coordinator holds its sync mutex until all pages of the reset have been acknowledged. */
    @Synchronized fun clearForSegment() {
        clearMemory()
        publish(true)
        check(!discardFiles().incomplete && disk.storedBytes() == 0L)
    }

    @Synchronized fun bind(device: String?) {
        check(!retired)
        if (bound && owner == device) {
            prune()
            return
        }
        owner = device
        bound = true
        try {
            val state = device?.let(disk::read)
            if (state == null) {
                clear()
                return
            }
            cursor = ProjectionCursor(state.integer("epoch"), state.integer("cursor"))
            lastSync = state.optLong("lastSync")
            refreshFailedAt = null
            val stored = state.getJSONObject("days")
            fullHistory = state.optBoolean("shared_history") && originals != null
            repairDays = state.optJSONArray("repair_days")?.strings().orEmpty().mapTo(mutableSetOf(), LocalDate::parse)
            val old = if (fullHistory) originals!!.archivedDays(checkNotNull(device)) else emptyMap()
            archived = old.keys.toSet()
            days = old.mapValues { (date, row) -> CachedDay(date, row) } + stored.keys().asSequence().associate {
                val date = LocalDate.parse(it)
                date to CachedDay(date, stored.getJSONObject(it))
            }
            withdrawRecords(deletedRecords(days.values.flatMapTo(mutableSetOf()) { it.references }))
            prune()
            publishHistory()
            publish(invalidate = true)
        } catch (_: Exception) {
            clear()
        }
    }

    @Synchronized fun clear() {
        clearMemory()
        disk.clear()
        check(!discardOriginals().incomplete)
    }

    /** Only recompress what is currently on disk. Never restore an earlier snapshot
     * after the user has withdrawn a record, disconnected or cleared the cache. */
    @Synchronized fun compactNext(device: String, first: Boolean): Boolean {
        if (retired || originalsBlocked || (bound && owner != device)) return true
        if (first) disk.compact(device)
        return originals?.compactNext() ?: true
    }

    @Synchronized fun usage(): TimelineCacheUsage {
        val bytes = disk.storedBytes() + (originals?.storedBytes() ?: 0)
        return TimelineCacheUsage(bytes, bytes > 0 || cursor != ProjectionCursor() || days.isNotEmpty())
    }

    @Synchronized fun discard(): ReclaimedSpace {
        clearMemory()
        return discardFiles()
    }

    private fun discardFiles(): ReclaimedSpace {
        val timeline = disk.discard()
        val records = discardOriginals()
        return ReclaimedSpace(timeline.bytes + records.bytes, timeline.incomplete || records.incomplete)
    }

    private fun clearMemory() {
        val invalidated = days.isNotEmpty() || cursor != ProjectionCursor()
        days = emptyMap()
        fullHistory = false
        incompleteOwner.value = null
        archived = emptySet()
        repairDays = emptySet()
        lastSync = 0L
        refreshFailedAt = null
        cursor = ProjectionCursor()
        publish(invalidated)
    }

    @Synchronized fun reset(epoch: Long) {
        check(!retired)
        clear()
        cursor = ProjectionCursor(epoch)
    }

    // Do not drop an entire day of unrelated activities for a single withdrawn record.
    private fun MutableMap<LocalDate, CachedDay>.withdrawBatch(ids: Set<String>) {
        if (ids.isEmpty()) return
        val rows = entries.iterator()
        while (rows.hasNext()) {
            val row = rows.next()
            val kept = row.value.withdraw(ids)
            if (kept === row.value) continue
            if (kept.day.items.isEmpty() && kept.day.drafts.isEmpty()) rows.remove() else row.setValue(kept)
        }
    }

    @Synchronized fun apply(epoch: Long, seq: Long, changes: JSONArray, syncedAt: Long? = null,
                            sharedHistory: Boolean = false) {
        check(!retired)
        val changedEpoch = cursor.epoch != 0L && epoch != cursor.epoch
        val previous = if (changedEpoch) ProjectionCursor() else cursor
        val next = if (changedEpoch) mutableMapOf() else days.toMutableMap()
        val oldest = oldest()
        var invalidate = changedEpoch
        val gone = mutableSetOf<String>()
        // Rebuild each affected day once per run of withdrawals. A later upsert can
        // legitimately include a newly corrected version of the same root.
        val pending = mutableSetOf<String>()
        for (change in changes.objects()) {
            val changeSeq = change.integer("seq")
            if (changeSeq <= previous.seq) continue
            val id = change.getString("id")
            when (change.getString("kind")) {
                "day" -> {
                    next.withdrawBatch(pending)
                    pending.clear()
                    val day = LocalDate.parse(id)
                    if (change.getString("op") == "delete") {
                        next.remove(day)
                        invalidate = true
                    } else {
                        val incoming = CachedDay(day, change.getJSONObject("data"))
                        if ((fullHistory && !changedEpoch) || incoming.retained(day, oldest)) {
                            next[day] = incoming.withdraw(deletedRecords(incoming.references))
                        } else next.remove(day)
                    }
                }
                "record_gone" -> {
                    pending.add(id)
                    gone.add(id)
                    invalidate = true
                }
            }
        }
        if (seq >= previous.seq) {
            next.withdrawBatch(pending)
            if (changedEpoch) check(!discardOriginals().incomplete) else removeOriginals(gone)
            pruneOriginals(oldest)
            // Remember the negotiated scope before the first original is fetched, even if
            // the connection drops immediately. Mailbox deltas have no capability field.
            commit(next, ProjectionCursor(epoch, seq), invalidate, syncedAt,
                enableHistory = originals != null && (sharedHistory || fullHistory && !changedEpoch))
        }
    }

    @Synchronized fun invalidate(epoch: Long, toSeq: Long, items: JSONArray) {
        check(!retired)
        if (cursor.epoch != 0L && cursor.epoch != epoch) {
            reset(epoch)
            return
        }
        if (cursor.epoch == epoch && toSeq <= cursor.seq) return
        val next = days.toMutableMap()
        val gone = mutableSetOf<String>()
        for (item in items.objects()) {
            val id = item.getString("id")
            when (item.getString("kind")) {
                "day" -> next.remove(LocalDate.parse(id))
                "record_gone" -> gone.add(id)
            }
        }
        next.withdrawBatch(gone)
        removeOriginals(gone)
        commit(next, cursor, invalidate = true)
    }

    @Synchronized fun withdrawRecords(ids: Set<String>) {
        if (ids.isEmpty()) return
        removeOriginals(ids)
        val next = days.mapValues { (_, value) -> value.withdraw(ids) }
        commit(next, cursor, invalidate = true)
    }

    @Synchronized fun refreshFailed() {
        refreshFailedAt = System.currentTimeMillis()
        publish(invalidate = false)
    }

    private fun oldest() = today().minusDays(TIMELINE_DAYS - 1L).timelineRange(zone()).start

    private fun CachedDay.retained(date: LocalDate, oldest: Instant): Boolean {
        // An adjacent canonical entity can still contain the start of the oldest local day.
        val end = day.range?.end ?: date.timelineRange(ZoneOffset.MIN).end
        return end > oldest || day.items.any { it.start >= oldest } || day.drafts.any { it.start >= oldest }
    }

    private fun prune() {
        val oldest = oldest()
        pruneOriginals(oldest)
        if (fullHistory) {
            if (days.any { (date, cached) -> date !in archived && !cached.retained(date, oldest) }) commit(days, cursor)
        } else {
            val retained = days.filter { (date, cached) -> cached.retained(date, oldest) }
            if (retained != days) commit(retained, cursor)
        }
    }

    private fun pruneOriginals(oldest: Instant) {
        owner?.let { device ->
            try {
                originals?.prune(device, oldest)
            } catch (_: Exception) {
                check(!discardOriginals().incomplete)
            }
        }
    }

    private fun commit(
        next: Map<LocalDate, CachedDay>, position: ProjectionCursor,
        invalidate: Boolean = false, syncedAt: Long? = null,
        enableHistory: Boolean = fullHistory && position.epoch == cursor.epoch,
        repaired: Set<LocalDate> = emptySet(),
        retry: Set<LocalDate> = emptySet(),
    ) {
        val timestamp = syncedAt ?: if (invalidate && position.epoch != cursor.epoch) 0 else lastSync
        val oldest = oldest()
        val cold = if (enableHistory) next.filterValuesByDate(oldest) else emptySet()
        // A removal can also mean a correction, or a segment with other surviving members. Keep dates only.
        val sameHistory = enableHistory && position.epoch == cursor.epoch
        val stale = if (sameHistory && invalidate) archived.filter { days[it] !== next[it] } else emptyList()
        val repairs = if (sameHistory) (repairDays + stale + retry) - repaired else emptySet()
        val historyChanged = enableHistory != fullHistory || repairs != repairDays
        val metadataChanged = position != cursor || timestamp != lastSync || historyChanged
        if (metadataChanged || next != days || cold != archived) {
            try {
                val device = checkNotNull(owner)
                val changed = (archived - cold).associateWith<LocalDate, JSONObject?> { null }.toMutableMap()
                for (date in cold) if (date !in archived || next[date] !== days[date]) changed[date] = next.getValue(date).data
                if (changed.isNotEmpty()) originals?.updateDays(device, changed)
                // Archived pages have their own durable checkpoint. Only re-encrypt the
                // recent snapshot when one of its rows, its cursor, or its repair list changes.
                if (metadataChanged || next.any { (day, row) -> day !in cold && (day in archived || row !== days[day]) } ||
                    days.keys.any { it !in archived && (it !in next || it in cold) }) {
                    val data = JSONObject()
                    next.forEach { (day, value) -> if (day !in cold) data.put(day.toString(), value.data) }
                    disk.write(device, JSONObject().put("epoch", position.epoch).put("shared_history", enableHistory)
                        .put("cursor", position.seq).put("days", data).put("lastSync", timestamp)
                        .put("repair_days", if (repairs.isEmpty()) null else JSONArray(repairs.map { it.toString() })))
                }
            } catch (error: Exception) {
                // A retry hint changes no content or authorization. The previous atomic snapshot
                // is still safe to search. Failed content invalidations must still fail closed.
                if (retry.isEmpty()) clear() else incompleteOwner.value = owner
                throw error
            }
            cursor = position
            archived = cold
            repairDays = repairs
            fullHistory = enableHistory
            days = next
            lastSync = timestamp
        }
        if (syncedAt != null) refreshFailedAt = null
        if (historyChanged || invalidate) publishHistory()
        publish(invalidate)
    }

    private fun Map<LocalDate, CachedDay>.filterValuesByDate(oldest: Instant) =
        entries.filterNot { (date, cached) -> cached.retained(date, oldest) }.mapTo(mutableSetOf()) { it.key }

    private fun publish(invalidate: Boolean) {
        if (invalidate) unstoredPrefetchReplies.clear()
        mutable.value = TimelineSnapshot(days.mapValues { it.value.day },
            mutable.value.invalidation + if (invalidate) 1 else 0, lastSync, refreshFailedAt)
    }
}
