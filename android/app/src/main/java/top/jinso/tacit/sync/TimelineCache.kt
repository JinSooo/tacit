package top.jinso.tacit.sync

import top.jinso.tacit.core.optionalString
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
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
)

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
    TimelineItem(
        item.getString("id"), OffsetDateTime.parse(item.getString("t_start")).toInstant(),
        item.getString("title"), (item.optionalString("description") ?: item.optionalString("excerpt")).orEmpty(),
        item.optJSONArray("sources")?.strings().orEmpty(), item.optJSONArray("devices")?.strings().orEmpty().toSet(),
        item.optJSONArray("record_ids")?.strings().orEmpty().toSet(), draft,
        item.offsetTime("t_end")?.toInstant(), item.optDouble("active_seconds", 0.0), item.optBoolean("late"),
        item.optBoolean("quiet"), item.optString("kind") == "focus",
    )
}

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
        if (references.none { it in ids }) return this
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
    fun clear()
    fun storedBytes(): Long
    fun discard(): ReclaimedSpace
}

internal data class TimelineCacheUsage(val bytes: Long, val canClear: Boolean)

/** One atomic encrypted snapshot commits the day edits and cursor together before the hub is acknowledged. */
internal class EncryptedTimelineDisk(context: Context) : TimelineDisk {
    private val file = AtomicFile(File(context.noBackupFilesDir, "timeline.cache"))

    override fun read(owner: String): JSONObject? {
        val data = try { file.readFully() } catch (_: FileNotFoundException) { return null }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, timelineKey("tacit.timeline.v1", create = false), GCMParameterSpec(128, data.copyOfRange(0, 12)))
        cipher.updateAAD(owner.toByteArray())
        return JSONObject(cipher.doFinal(data, 12, data.size - 12).toString(Charsets.UTF_8))
    }

    override fun write(owner: String, state: JSONObject) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, timelineKey("tacit.timeline.v1", create = true))
        cipher.updateAAD(owner.toByteArray())
        val data = cipher.iv + cipher.doFinal(state.toString().toByteArray())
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
    var cursor = ProjectionCursor()
        private set
    private val mutable = MutableStateFlow(TimelineSnapshot())
    val snapshots = mutable.asStateFlow()

    private var retired = false
    private var originalsBlocked = false

    @Synchronized fun originalSnapshot(device: String, access: TimelineOriginalAccess, pinnedVersion: String? = null): TimelineOriginalSnapshot? =
        if (access == TimelineOriginalAccess.DETAIL && pinnedVersion == null && !retired && !originalsBlocked &&
            owner == device && cursor.epoch != 0L) TimelineOriginalSnapshot(device, cursor.epoch, snapshots.value.invalidation)
        else null

    @Synchronized fun readOriginals(device: String, ids: Set<String>, access: TimelineOriginalAccess): List<TimelineOriginal> {
        if (originalSnapshot(device, access) == null) return emptyList()
        val window = oldest()
        val referenced = referencedOriginals(ids)
        return try {
            originals?.read(device, referenced).orEmpty().filter { it.retentionTime() >= window }
        } catch (_: Exception) {
            discardOriginals()
            emptyList()
        }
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
            val referenced = referencedOriginals(writable)
            val eligible = records.filter { it.id in referenced && it.cacheable && it.retentionTime() >= window }
            disk.replace(snapshot.owner, writable, eligible.map(TimelineOriginal::forCache))
        } catch (_: Exception) {
            discardOriginals()
        }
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
        return try {
            (ids - disk.present(snapshot.owner, ids)).toList()
        } catch (_: Exception) {
            discardOriginals()
            emptyList()
        }
    }

    private fun referencedOriginals(ids: Set<String>): Set<String> =
        days.values.flatMapTo(mutableSetOf()) { day -> day.originalIds.filter { it in ids } }

    private fun discardOriginals(): ReclaimedSpace {
        originalsBlocked = true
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
            days = stored.keys().asSequence().associate {
                val date = LocalDate.parse(it)
                date to CachedDay(date, stored.getJSONObject(it))
            }
            withdrawRecords(deletedRecords(days.values.flatMapTo(mutableSetOf()) { it.references }))
            prune()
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

    @Synchronized fun apply(epoch: Long, seq: Long, changes: JSONArray, syncedAt: Long? = null) {
        check(!retired)
        val changedEpoch = cursor.epoch != 0L && epoch != cursor.epoch
        val previous = if (changedEpoch) ProjectionCursor() else cursor
        val next = if (changedEpoch) mutableMapOf() else days.toMutableMap()
        val oldest = oldest()
        var invalidate = changedEpoch
        val gone = mutableSetOf<String>()
        for (change in changes.objects()) {
            val changeSeq = change.integer("seq")
            if (changeSeq <= previous.seq) continue
            val id = change.getString("id")
            when (change.getString("kind")) {
                "day" -> {
                    val day = LocalDate.parse(id)
                    if (change.getString("op") == "delete") {
                        next.remove(day)
                        invalidate = true
                    } else {
                        val incoming = CachedDay(day, change.getJSONObject("data"))
                        if (incoming.retained(day, oldest)) {
                            next[day] = incoming.withdraw(deletedRecords(incoming.references))
                        } else next.remove(day)
                    }
                }
                "record_gone" -> {
                    next.entries.removeAll { id in it.value.references }
                    gone.add(id)
                    invalidate = true
                }
            }
        }
        if (seq >= previous.seq) {
            if (changedEpoch) check(!discardOriginals().incomplete) else removeOriginals(gone)
            pruneOriginals(oldest)
            commit(next, ProjectionCursor(epoch, seq), invalidate, syncedAt)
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
                "record_gone" -> {
                    next.entries.removeAll { id in it.value.references }
                    gone.add(id)
                }
            }
        }
        removeOriginals(gone)
        commit(next, cursor, invalidate = true)
    }

    @Synchronized fun withdrawRecords(ids: Set<String>) {
        if (ids.isEmpty()) return
        removeOriginals(ids)
        val next = days.mapValues { (_, value) -> value.withdraw(ids) }
        commit(next, cursor, invalidate = next != days)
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
        val retained = days.filter { (date, cached) -> cached.retained(date, oldest) }
        if (retained != days) commit(retained, cursor)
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
    ) {
        val timestamp = syncedAt ?: if (invalidate && position.epoch != cursor.epoch) 0 else lastSync
        if (next != days || position != cursor || timestamp != lastSync) {
            val data = JSONObject()
            next.forEach { (day, value) -> data.put(day.toString(), value.data) }
            try {
                disk.write(checkNotNull(owner), JSONObject().put("epoch", position.epoch)
                    .put("cursor", position.seq).put("days", data).put("lastSync", timestamp))
            } catch (error: Exception) {
                clear()
                throw error
            }
            cursor = position
            days = next
            lastSync = timestamp
        }
        if (syncedAt != null) refreshFailedAt = null
        publish(invalidate)
    }

    private fun publish(invalidate: Boolean) {
        mutable.value = TimelineSnapshot(days.mapValues { it.value.day },
            mutable.value.invalidation + if (invalidate) 1 else 0, lastSync, refreshFailedAt)
    }
}
