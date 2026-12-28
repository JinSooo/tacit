package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.ReclaimedSpace
import java.io.IOException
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

    @Test fun aSmallOriginalRequestDoesNotScanUnrelatedRootsOrAcceptUnreferencedRecords() {
        val unrelated = List(2_000) { "unrelated-$it" }
        addDay(*unrelated.toTypedArray(), first.id)
        var lookups = 0
        val requested = object : Set<String> by setOf(first.id) {
            override fun contains(element: String): Boolean {
                lookups++
                return element == first.id
            }
        }
        val extra = original("unrequested")
        cache.saveOriginals(snapshot(), requested, listOf(first, extra, original(unrelated.first())))
        assertEquals(listOf(first), originals.records.values.toList())
        assertEquals(listOf(first), read(first.id, extra.id))
        assertTrue("Checked $lookups root IDs for one requested record", lookups < 10)
    }

    @Test fun multipleRequestedRecordsKeepTimelineOrderAndAWithdrawalRemovesTheLastReference() {
        val second = original("second")
        addDay(first.id, second.id)
        save(first, second)
        assertEquals(listOf(first, second), read(second.id, first.id))
        addDay(second.id, seq = 2)
        assertEquals(listOf(second), read(first.id, second.id))
        assertTrue(read(first.id).isEmpty())
    }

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

    @Test fun aCommonWordShowsOnePageBeforeReadingTheRestAndTiesDoNotSkipBetweenPages() = runBlocking {
        val rows = (0..154).map { original("row-" + it.toString().padStart(4, '0')) }
        val ids = rows.map { it.id }
        addDay(*ids.toTypedArray())
        save(*rows.toTypedArray())
        var reads = 0
        originals.beforeRead = { reads++ }
        val pages = mutableListOf<Int>()
        val matches = cache.searchOriginals(owner, "tag", emptySet(), more = { batch ->
            if (pages.isEmpty()) {
                assertEquals(1, reads)
                assertEquals(ids.reversed().take(50), batch.keys.toList())
            }
            pages += batch.size
            true
        }) { it.body }
        assertEquals(listOf(50, 100, 150), pages)
        assertEquals(ids.reversed(), matches.keys.toList())
        reads = 0
        cache.searchOriginals(owner, "tag", emptySet(), more = { false }) { it.body }
        assertEquals(1, reads)
        val withdrawn = cache.searchOriginals(owner, "tag", emptySet(), more = {
            cache.withdrawRecords(setOf(ids.last()))
            true
        }) { it.body }
        assertTrue(withdrawn.isEmpty())
    }

    @Test fun dispersedLongPhraseHitsShareKeyWindowsButRecheckVisibilityEveryBodyBatch() = runBlocking {
        val phrase = "蓝色风铃"
        val size = OriginalSearch.window(phrase) + 103
        val rows = (1..size).map { original("key-" + it.toString().padStart(5, '0')).copy(
            body = if (it == 1) phrase else "蓝色风向标和银色风铃") }
        val ids = rows.mapTo(linkedSetOf()) { it.id }
        addDay(rows.first().id)
        originals.replace(owner, ids, rows, shared = true)
        var reads = 0
        originals.beforeRead = { reads++ }
        val result = cache.searchOriginals(owner, phrase, emptySet()) { it.body.takeIf { text -> phrase in text } }
        assertEquals(mapOf(rows.first().id to phrase), result)
        assertEquals(2, originals.candidateReads)
        assertEquals((size + TIMELINE_ORIGINAL_BATCH - 1) / TIMELINE_ORIGINAL_BATCH, reads)
        val interrupted = cache.searchOriginals(owner, phrase, emptySet(), more = {
            cache.withdrawRecords(setOf(rows.first().id))
            true
        }) { it.body }
        assertTrue(interrupted.isEmpty())
    }

    @Test fun originalSearchFollowsTheCurrentPermissionAndStopsAtAWithdrawal() = runBlocking {
        val second = first.copy(id = "second")
        addDay(first.id, second.id)
        save(first, second)
        suspend fun search(device: String = owner) = cache.searchOriginals(device, "tag", setOf(second.id)) { it.body }
        assertEquals(mapOf(first.id to first.body), search())
        assertTrue(search("other:phone").isEmpty())
        val corrected = first.copy(body = "Use the red tag")
        save(corrected)
        assertEquals(mapOf(first.id to corrected.body), search())
        val inflight = cache.searchOriginals(owner, "tag", emptySet()) {
            cache.withdrawRecords(setOf(first.id))
            it.body
        }
        assertTrue(inflight.isEmpty())
        assertTrue(search().isEmpty())
        addDay(first.id, seq = 2)
        assertTrue(search().isEmpty())
        save(first)
        cache.apply(1, 3, JSONArray(listOf(change(3, "day", today.toString()))))
        assertTrue(search().isEmpty())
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

    @Test fun backgroundOnlyChecksMissingIdsWhenItHasADirectRoute() = runBlocking {
        prefetchTimelineOriginals(null, Mutex(), missing = { error("No direct connection") }, isCurrent = { true }) { _, _ ->
            error("Relay must not prefetch")
        }
    }

    @Test fun repeatedPrefetchSkipsEveryAnsweredOriginalInTheSameSnapshot() = runBlocking {
        val fixture = mixedPrefetchFixture()
        val generation = snapshot()
        val requests = mutableListOf<Set<String>>()
        prefetch(generation, requests, fixture)
        assertEquals(setOf(first.id), read(*fixture.keys.toTypedArray()).map { it.id }.toSet())
        prefetch(generation, requests, fixture)
        assertEquals(listOf(fixture.keys), requests)
    }

    @Test fun invalidationLetsPrefetchRetryTheThreeUnstoredOriginalsOnce() = runBlocking {
        val fixture = mixedPrefetchFixture()
        val generation = snapshot()
        val requests = mutableListOf<Set<String>>()
        prefetch(generation, requests, fixture)
        prefetch(generation, requests, fixture)
        cache.invalidate(1, 2, JSONArray(listOf(change(2, "record_gone", "unrelated-fixture"))))
        val invalidated = snapshot()
        assertEquals(generation.copy(invalidation = generation.invalidation + 1), invalidated)
        prefetch(invalidated, requests, fixture)
        prefetch(invalidated, requests, fixture)
        assertEquals(listOf(fixture.keys, fixture.keys - first.id), requests)
    }

    @Test fun networkFailureDuringPaginationRetriesTheWholeBatchBeforeRememberingReplies() = runBlocking {
        val fixture = mixedPrefetchFixture()
        val generation = snapshot()
        val requests = mutableListOf<Set<String>>()
        val failure = IOException("Fixture connection dropped")
        try {
            prefetch(generation, requests, fixture) { body ->
                if (body.has("cursor")) throw failure
                JSONObject().put("records", JSONArray(listOf(fixture.getValue("phone")))).put("next_cursor", "rest")
            }
            fail("Expected the interrupted page to fail")
        } catch (error: IOException) {
            assertSame(failure, error)
        }
        assertTrue(read(first.id).isEmpty())
        prefetch(generation, requests, fixture)
        prefetch(generation, requests, fixture)
        assertEquals(List(3) { fixture.keys }, requests)
    }

    @Test fun newlyReferencedOriginalIsTheOnlyRequestAfterAnOrdinaryDayUpdate() = runBlocking {
        val fixture = mixedPrefetchFixture()
        val generation = snapshot()
        val requests = mutableListOf<Set<String>>()
        prefetch(generation, requests, fixture)
        val added = fixture + ("added" to wire("added", "New fixture text"))
        addDay(*added.keys.toTypedArray(), seq = 2)
        assertEquals(generation, snapshot())
        prefetch(generation, requests, added)
        assertEquals(listOf(fixture.keys, setOf("added")), requests)
    }

    @Test fun cancelledBatchRetriesAndOnlyExplicitRepliesSuppressLaterPrefetches() = runBlocking {
        val ids = setOf("private", "missing", "unanswered")
        addDay(*ids.toTypedArray())
        val generation = snapshot()
        val requests = mutableListOf<Set<String>>()
        val response = JSONObject().put("records", JSONArray(listOf(JSONObject().put("id", "private").put("redacted_private", true))))
            .put("missing", JSONArray(listOf("missing")))
        val secondPage = CompletableDeferred<Unit>()
        val paused = CompletableDeferred<JSONObject>()
        val job = launch {
            prefetch(generation, requests, emptyMap()) { body ->
                if (body.has("cursor")) {
                    secondPage.complete(Unit)
                    paused.await()
                } else JSONObject(response.toString()).put("next_cursor", "rest")
            }
        }
        secondPage.await()
        job.cancelAndJoin()
        prefetch(generation, requests, emptyMap()) { response }
        prefetch(generation, requests, emptyMap()) { JSONObject().put("records", JSONArray()) }
        assertEquals(listOf(ids, ids, ids, setOf("unanswered")), requests)
    }

    @Test fun prefetchBatchesFiftyAndStopsWhenTheRouteOrGenerationChanges() = runBlocking {
        val ids = (1..121).map { "fixture-$it" }
        val requested = mutableListOf<List<String>>()
        val saved = mutableListOf<String>()
        var active = true
        val direct: TimelineRequest = { op, body ->
            assertEquals("records.get", op)
            val batch = body.getJSONArray("ids").let { array -> (0 until array.length()).map(array::getString) }
            assertEquals(metadataOnlySources, body.getJSONArray("exclude_body_sources").let { array ->
                (0 until array.length()).map(array::getString).toSet()
            })
            assertEquals(PREFETCH_BODY_CHARS, body.getInt("max_body_chars"))
            requested.add(batch)
            if (requested.size == 2) {
                active = false
                JSONObject().put("records", JSONArray()).put("next_cursor", "unused")
            } else JSONObject().put("records", JSONArray(batch.map { wire(it, "Green tag") }))
        }
        prefetchTimelineOriginals(direct, Mutex(), { ids }, { active }) { batch, rows ->
            assertEquals(batch, rows.map { it.id }.toSet())
            saved.addAll(rows.map { it.id })
        }
        assertEquals(listOf(ids.take(50), ids.drop(50).take(50)), requested)
        assertEquals(ids.take(50), saved)
    }

    @Test fun detailGetsTheNextPageSlotAndItsFullBodySurvivesAnInFlightPrefetch() = runBlocking {
        addDay(first.id)
        val generation = snapshot()
        assertEquals(listOf(first.id), cache.missingOriginals(generation))
        val lock = Mutex()
        val started = CompletableDeferred<Unit>()
        val reply = CompletableDeferred<Unit>()
        val sequence = mutableListOf<String>()
        val direct: TimelineRequest = { _, body ->
            if (!body.has("cursor")) {
                sequence.add("prefetch first page")
                started.complete(Unit)
                reply.await()
                JSONObject().put("records", JSONArray(listOf(wire(first.id, "Use the ", truncated = true)))).put("next_cursor", "rest")
            } else {
                sequence.add("prefetch second page")
                JSONObject().put("records", JSONArray(listOf(wire(first.id, "green", truncated = true))))
            }
        }
        val job = async {
            prefetchTimelineOriginals(direct, lock, { cache.missingOriginals(generation) }, { true }) { ids, rows ->
                assertTrue(rows.single().bodyTruncated)
                cache.saveOriginals(generation, ids, rows, prefetched = true)
            }
        }
        started.await()
        val detail = async {
            lock.withLock {
                sequence.add("detail")
                save(first)
            }
        }
        yield()
        reply.complete(Unit)
        detail.await()
        job.await()
        assertEquals(listOf("prefetch first page", "detail", "prefetch second page"), sequence)
        assertEquals(listOf(first), read(first.id))
        assertTrue(cache.missingOriginals(generation).isEmpty())
    }

    @Test fun detailRefillsAPrefetchedPreviewWithoutRequestingABodyLimit() = runBlocking {
        addDay(first.id)
        val generation = snapshot()
        prefetchTimelineOriginals({ _, _ ->
            JSONObject().put("records", JSONArray(listOf(wire(first.id, "Use the green", truncated = true))))
        }, Mutex(), { cache.missingOriginals(generation) }, { true }) { ids, rows ->
            cache.saveOriginals(generation, ids, rows, prefetched = true)
        }
        assertTrue(read(first.id).single().bodyTruncated)
        assertEquals("Use the green", read(first.id).single().body)
        val full = readTimelineOriginals(setOf(first.id)) { _, body ->
            assertFalse(body.has("max_body_chars"))
            assertFalse(body.has("exclude_body_sources"))
            JSONObject().put("records", JSONArray(listOf(wire(first.id, first.body))))
        }
        cache.saveOriginals(generation, setOf(first.id), full)
        assertFalse(read(first.id).single().bodyTruncated)
        assertEquals(first.body, read(first.id).single().body)
    }

    private fun newCache() = TimelineCache(disk, zone = { ZoneOffset.UTC }, originals = originals, today = { today }).apply { bind(owner) }

    private fun original(id: String) = TimelineOriginal(id, "mac.audio", "Fixture inventory", "Use the green tag",
        Instant.parse("2026-12-14T08:00:00Z"), mapOf(0 to "Use the white tag"), mapOf(0 to "Speaker 1"),
        mapOf(0 to "Use the green tag", 1 to null), cacheable = true)

    private fun wire(id: String, body: String, truncated: Boolean = false) = JSONObject().put("id", id).put("source", first.source)
        .put("title", first.title).put("t_start", first.start.toString()).put("body", body).put("cacheable", true)
        .put("body_truncated", truncated)

    private fun mixedPrefetchFixture(): Map<String, JSONObject> {
        val old = first.start.minusSeconds(31 * 86_400L)
        val rows = linkedMapOf(
            first.id to wire(first.id, first.body),
            "phone" to wire("phone", "Phone fixture text").put("source", "android.audio"),
            "restricted" to wire("restricted", "Visible root of a restricted version family").apply { remove("cacheable") },
            "old" to wire("old", "Old fixture text").put("t_start", old.toString()).put("t_end", old.plusSeconds(60).toString()),
        )
        // The computer omits cacheable on the complete family when any revision is private.
        addDay(*rows.keys.toTypedArray())
        return rows
    }

    private suspend fun prefetch(
        generation: TimelineOriginalSnapshot, requests: MutableList<Set<String>>, fixture: Map<String, JSONObject>,
        reply: (suspend (JSONObject) -> JSONObject)? = null,
    ) {
        prefetchTimelineOriginals({ op, body ->
            assertEquals("records.get", op)
            val ids = body.getJSONArray("ids").strings().toSet()
            requests.add(ids)
            reply?.invoke(body) ?: JSONObject().put("records", JSONArray(ids.map(fixture::getValue)))
        }, Mutex(), { cache.missingOriginals(generation) }, { generation == snapshot() }) { ids, rows ->
            cache.saveOriginals(generation, ids, rows, prefetched = true)
        }
    }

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

internal class TestTimelineDisk : TimelineDisk {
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

internal class TestOriginalDisk : TimelineOriginalDisk {
    val records = linkedMapOf<Pair<String, String>, TimelineOriginal>()
    var beforeRead: () -> Unit = {}
    override fun read(owner: String, ids: Set<String>): List<TimelineOriginal> {
        beforeRead()
        return ids.mapNotNull { records[owner to it] }
    }
    var candidateReads = 0
    override fun candidates(owner: String, phrase: String, after: OriginalCursor?): List<OriginalCursor> {
        candidateReads++
        return records.filterKeys { it.first == owner }.values.map { OriginalCursor(it.retentionTime().toEpochMilli(), it.id) }
            .sortedWith(compareByDescending<OriginalCursor> { it.until }.thenByDescending { it.id })
            .filter { after == null || it.until < after.until || it.until == after.until && it.id < after.id }
            .take(OriginalSearch.window(phrase) + 1)
    }
    override fun present(owner: String, ids: Set<String>) = ids.filterTo(mutableSetOf()) { (owner to it) in records }
    private val scans = mutableMapOf<String, TextScan>()
    private val history = mutableMapOf<Pair<String, String>, Boolean>()
    private val archived = mutableMapOf<Pair<String, java.time.LocalDate>, JSONObject>()
    override fun archivedDays(owner: String) = archived.filterKeys { it.first == owner }.mapKeys { it.key.second }
    override fun updateDays(owner: String, rows: Map<java.time.LocalDate, JSONObject?>) {
        for ((date, row) in rows) if (row == null) archived.remove(owner to date) else archived[owner to date] = row
    }
    override fun versions(owner: String, ids: Set<String>) = ids.mapNotNull { id ->
        records[owner to id]?.takeUnless { it.bodyTruncated }?.versionId?.let { id to it }
    }.toMap()
    override fun scan(owner: String) = scans[owner] ?: TextScan()
    override fun checkpoint(owner: String, scan: TextScan) { scans[owner] = scan }
    override fun shared(owner: String, ids: Set<String>) = ids.filterTo(mutableSetOf()) { history[owner to it] == true }
    override fun withdrawn(owner: String) = history.filter { it.key.first == owner && !it.value }.keys.map { it.second }.toSet()
    override fun promote(owner: String, ids: Set<String>) {
        for (id in ids) if (records[owner to id]?.bodyTruncated == false) history[owner to id] = true
    }
    override fun replace(owner: String, ids: Set<String>, records: List<TimelineOriginal>, shared: Boolean) {
        for (id in ids) this.records.remove(owner to id)
        for (id in ids - records.map { it.id }.toSet()) {
            if (shared || history[owner to id] == true) history.remove(owner to id)
        }
        for (record in records) this.records[owner to record.id] = record
        if (shared) promote(owner, ids)
    }
    var retryWrites = 0
    override fun retryShared(owner: String, ids: Set<String>) {
        retryWrites++
        for (id in ids) history.putIfAbsent(owner to id, false)
    }
    override fun remove(owner: String, ids: Set<String>) {
        for (id in ids) {
            records.remove(owner to id)
            if (history.containsKey(owner to id)) history[owner to id] = false
        }
    }
    override fun prune(owner: String, oldest: Instant) {
        records.entries.removeAll { (key, value) -> key.first == owner && history[key] != true && value.retentionTime() < oldest }
    }
    override fun storedBytes() = records.size.toLong()
    override fun discard() = ReclaimedSpace(storedBytes()).also { records.clear(); history.clear(); scans.clear(); archived.clear() }
}
