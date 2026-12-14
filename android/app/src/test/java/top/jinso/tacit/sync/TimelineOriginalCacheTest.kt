package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.ReclaimedSpace
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset

class TimelineOriginalCacheTest {
    private val owner = "hub:phone"
    private var today = LocalDate.parse("2026-12-14")
    private val disk = TestTimelineDisk()
    private val originals = TestOriginalDisk()
    private val cache = newCache()
    private val first = original("fixture")

    @Test fun storesTheCurrentOriginalAndOpensItAgainAfterRestart() {
        addDay(first.id)
        save(first)
        assertEquals(first, newCache().readOriginals(owner, setOf(first.id), TimelineOriginalAccess.DETAIL).single())
        assertEquals(first, decodeOriginal(JSONObject(first.encode().toString())))
        val corrected = first.copy(body = "Use the blue tag")
        save(corrected)
        assertEquals(listOf(corrected), read(first.id))
        assertEquals(disk.storedBytes() + originals.storedBytes(), cache.usage().bytes)
    }

    @Test fun staleFetchCannotWriteAfterOwnerEpochOrInvalidationChanges() {
        addDay(first.id)
        val staleEpoch = snapshot()
        addDay(first.id, epoch = 2)
        cache.saveOriginals(staleEpoch, setOf(first.id), listOf(first))
        assertTrue(read(first.id).isEmpty())

        val staleInvalidation = snapshot()
        cache.invalidate(2, 3, JSONArray(listOf(change(3, "day", today.toString()))))
        addDay(first.id, epoch = 2, seq = 3)
        cache.saveOriginals(staleInvalidation, setOf(first.id), listOf(first))
        assertTrue(read(first.id).isEmpty())

        val staleOwner = snapshot()
        cache.bind("another:phone")
        addDay(first.id, epoch = 2)
        cache.saveOriginals(staleOwner, setOf(first.id), listOf(first))
        assertTrue(originals.records.isEmpty())
    }

    @Test fun recordGoneDeletesTheOriginalBeforeSavingTheCursorAndDayDeletionLeavesOtherOriginalsAlone() {
        val second = original("second")
        addDay(first.id, second.id)
        save(first, second)
        disk.beforeWrite = { assertEquals(setOf(second.id), originals.records.values.map { it.id }.toSet()) }
        cache.apply(1, 3, JSONArray(listOf(change(2, "day", today.toString()), change(3, "record_gone", first.id))))
        assertEquals(3L, disk.state?.getLong("cursor"))
        assertEquals(listOf(second), originals.records.values.toList())
        cache.invalidate(1, 4, JSONArray(listOf(change(4, "record_gone", second.id))))
        assertTrue(originals.records.isEmpty())
        assertEquals(3L, disk.state?.getLong("cursor"))
    }

    @Test fun prunesOriginalsWhenTheyAgeOutEvenAfterTheirDayDisappears() {
        addDay(first.id)
        save(first)
        cache.apply(1, 2, JSONArray(listOf(change(2, "day", today.toString()))))
        today = today.plusDays(29)
        cache.bind(owner)
        assertEquals(listOf(first), originals.records.values.toList())
        today = today.plusDays(1)
        cache.bind(owner)
        assertTrue(originals.records.isEmpty())
    }

    @Test fun clearingTheTimelineClearsTheWholeOriginalStore() {
        val clearPaths: List<(TimelineCache) -> Unit> = listOf(
            { it.clear() }, { it.discard() }, { it.clearForSegment() }, { it.reset(2) },
            { TimelineSync(it).role("collect") }, { it.bind("new-hub:phone") }, { it.retireForSegmentDelete() },
        )
        for (clear in clearPaths) {
            val local = newCache()
            addDay(first.id, target = local)
            val generation = checkNotNull(local.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
            local.saveOriginals(generation, setOf(first.id), listOf(first))
            assertTrue(local.usage().bytes > 0)
            clear(local)
            local.saveOriginals(generation, setOf(first.id), listOf(first))
            assertEquals(0L, originals.storedBytes())
            assertEquals(0L, local.usage().bytes)
        }
    }

    @Test fun oldHubOrMissingVersionDoesNotCacheAndEvictsThePreviousCopy() = runBlocking {
        addDay(first.id)
        save(first)
        val raw = JSONObject().put("id", first.id).put("source", first.source).put("title", first.title)
            .put("t_start", first.start.toString()).put("body", first.body)
        val versions = readTimelineOriginals(setOf(first.id)) { _, _ -> JSONObject().put("records", JSONArray(listOf(raw))) }
        assertEquals(first.body, versions.single().body)
        assertFalse(versions.single().cacheable)
        cache.saveOriginals(snapshot(), setOf(first.id), versions)
        assertTrue(read(first.id).isEmpty())
    }

    @Test fun backdropOriginalsCacheOnlyMetadataAndAskDoesNotUseThisStore() {
        val screen = first.copy(source = "mac.screen", app = "Fixture editor", end = first.start.plusSeconds(7))
        val browser = screen.copy(id = "browser", source = "windows.browser")
        addDay(screen.id, browser.id)
        save(screen, browser)
        assertEquals(listOf(screen, browser).map {
            it.copy(body = "", previousLines = emptyMap(), previousSpeakers = emptyMap(), relisten = emptyMap(), bodyExpired = true)
        }, read(screen.id, browser.id))
        assertNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL, pinnedVersion = first.id))
        assertNull(cache.originalSnapshot(owner, TimelineOriginalAccess.ASK))
        originals.beforeRead = { error("Ask must not open the disk cache") }
        assertTrue(cache.readOriginals(owner, setOf(first.id), TimelineOriginalAccess.ASK).isEmpty())
        assertTrue(cache.readOriginals("other:phone", setOf(first.id), TimelineOriginalAccess.DETAIL).isEmpty())
    }

    private fun newCache() = TimelineCache(disk, zone = { ZoneOffset.UTC }, originals = originals, today = { today }).apply { bind(owner) }

    private fun original(id: String) = TimelineOriginal(id, "mac.audio", "Fixture inventory", "Use the green tag",
        Instant.parse("2026-12-14T08:00:00Z"), mapOf(0 to "Use the white tag"), mapOf(0 to "Speaker 1"),
        mapOf(0 to "Use the green tag", 1 to null), cacheable = true)

    private fun snapshot() = checkNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
    private fun read(vararg ids: String) = cache.readOriginals(owner, ids.toSet(), TimelineOriginalAccess.DETAIL)
    private fun save(vararg records: TimelineOriginal) = cache.saveOriginals(snapshot(), records.map { it.id }.toSet(), records.toList())

    private fun addDay(vararg ids: String, epoch: Long = 1, seq: Long = 1, target: TimelineCache = cache) {
        val row = JSONObject().put("id", "fixture-segment").put("title", "Fixture inventory").put("t_start", first.start.toString())
            .put("record_ids", JSONArray(ids.toList()))
        val detail = JSONObject().put("items", JSONArray(listOf(row)))
        val day = change(seq, "day", today.toString()).put("op", "upsert").put("data", JSONObject().put("detail", detail))
        target.apply(epoch, seq, JSONArray(listOf(day)))
    }

    private fun change(seq: Long, kind: String, id: String) = JSONObject().put("seq", seq).put("kind", kind).put("id", id).put("op", "delete")
}

private class TestTimelineDisk : TimelineDisk {
    private var owner: String? = null
    var state: JSONObject? = null
        private set
    var beforeWrite: () -> Unit = {}
    override fun read(owner: String) = state.takeIf { this.owner == owner }
    override fun write(owner: String, state: JSONObject) {
        beforeWrite()
        this.owner = owner
        this.state = state
    }
    override fun clear() { state = null }
    override fun storedBytes() = if (state == null) 0L else 1L
    override fun discard() = ReclaimedSpace(storedBytes()).also { clear() }
}

private class TestOriginalDisk : TimelineOriginalDisk {
    val records = linkedMapOf<Pair<String, String>, TimelineOriginal>()
    var beforeRead: () -> Unit = {}
    override fun read(owner: String, ids: Set<String>): List<TimelineOriginal> {
        beforeRead()
        return ids.mapNotNull { records[owner to it] }
    }
    override fun replace(owner: String, ids: Set<String>, records: List<TimelineOriginal>) {
        remove(owner, ids)
        for (record in records) this.records[owner to record.id] = record
    }
    override fun remove(owner: String, ids: Set<String>) { for (id in ids) records.remove(owner to id) }
    override fun prune(owner: String, oldest: Instant) {
        records.entries.removeAll { (key, value) -> key.first == owner && value.retentionTime() < oldest }
    }
    override fun storedBytes() = records.size.toLong()
    override fun discard() = ReclaimedSpace(storedBytes()).also { records.clear() }
}
