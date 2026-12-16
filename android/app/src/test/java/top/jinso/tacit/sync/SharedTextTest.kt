package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.ui.findTimelineSegments
import top.jinso.tacit.ui.matchingQuote
import java.io.File
import java.io.IOException
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset

class SharedTextTest {
    private val sample = JSONObject(File("../../schema/fixtures/phone-shared-text.json").readText())
    private val now = Instant.parse(sample.getString("now"))
    private val rows = sample.getJSONArray("records").objects()
    private val old = rows[0].getString("id")
    private val recent = rows[2].getString("id")
    private val screen = rows[3].getString("id")
    private val owner = "hub:android-abcd2345"
    private val timeline = TestTimelineDisk()
    private val originals = TestOriginalDisk()
    private val deleted = mutableSetOf<String>()
    private fun openCache() = TimelineCache(timeline, { ids -> ids.intersect(deleted) }, { ZoneOffset.UTC }, originals) {
        now.atZone(ZoneOffset.UTC).toLocalDate()
    }.apply { bind(owner) }
    private var cache = openCache().apply { apply(1, 1, JSONArray()) }
    private val requests = mutableListOf<String>()
    private val unavailable = mutableSetOf<String>()
    private val confirmedGone = mutableSetOf<String>()
    private var failOn: String? = null
    private var beforeReply: (Set<String>) -> Unit = {}
    private var route = true

    private fun answer(op: String, body: JSONObject): JSONObject {
        if (op == "history.shared") {
            assertEquals(1, body.getInt("epoch"))
            if (body.getString("kind") == "days") {
                val days = JSONArray()
                val day = sample.getJSONObject("history").getJSONObject("day")
                if (old !in unavailable || day.getJSONArray("drafts").length() > 1) days.put(day)
                return JSONObject().put("days", days)
            }
            val cursor = body.optString("cursor", "")
            requests += "list:$cursor"
            assertEquals("records", body.getString("kind"))
            val page = when {
                body.getLong("since") == 4L -> emptyList()
                cursor.isEmpty() -> listOf(rows[3], rows[2]).map { JSONObject(it.toString()).apply {
                    remove("body"); put("version_id", getString("id")); put("date", "2026-12-15")
                } }
                else -> listOf(sample.getJSONObject("history").getJSONObject("header"))
            }
            return JSONObject().put("records", JSONArray(page)).put("through", 4)
                .put("next_cursor", if (cursor.isEmpty() && page.isNotEmpty()) "before" else JSONObject.NULL)
        }
        assertEquals("records.get", op)
        assertTrue(body.getBoolean("include_corrections"))
        assertTrue("mac.screen" in body.getJSONArray("exclude_body_sources").strings())
        assertFalse(body.has("max_body_chars"))
        val ids = body.getJSONArray("ids").strings().toSet()
        assertFalse(rows[1].getString("id") in ids)
        requests += ids
        if (failOn in ids) throw IOException("interrupted between list and body")
        val reply = JSONArray()
        for (id in ids - unavailable) {
            val row = JSONObject(rows.single { it.getString("id") == id }.toString()).put("cacheable", true)
            if (id == screen) row.put("body", "").put("body_omitted", true)
            reply.put(row)
            if (id == old) reply.put(JSONObject().put("id", id)
                .put("corrections", JSONArray().put(JSONObject(rows[1].toString()).put("cacheable", true))))
        }
        beforeReply(ids)
        return JSONObject().put("records", reply)
    }

    private suspend fun backfill(pages: Int = 8) = backfillSharedText(cache,
        requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL)), ::answer, Mutex(),
        "android-abcd2345", { route }, pages, onUnavailable = { confirmedGone += it })

    private suspend fun find(term: String) = findTimelineSegments(emptyMap(), emptySet(), term,
        cache.searchOriginals(owner, term, emptySet()) { it.matchingQuote(term) }, ZoneOffset.UTC)

    private fun projection(supported: Boolean = true) {
        val page = JSONObject().put("epoch", 1).put("cursor", 1).put("changes", JSONArray())
            .put("reset", false).put("more", false).put("original_prefetch", true)
        if (supported) page.put("shared_history", 1)
        TimelineSync(cache).applyPage(page, cache.cursor)
    }

    @Test fun aLateImportCannotLookLikeACompleteSearchWhenItsFirstBodyFailed() = runBlocking {
        projection()
        // Yesterday's scan reached both ends. An old note has since been imported on the computer.
        val snap = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        assertTrue(cache.checkpointText(snap, TextScan(since = 2, daysDone = true)))
        assertNull(cache.pendingHistory.value)
        failOn = old
        suspend fun receive() = backfillSharedText(cache,
            requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL)), { op, body ->
                if (op == "history.shared" && body.getString("kind") == "records") {
                    JSONObject().put("through", 4).put("records", JSONArray().apply {
                        if (body.getLong("since") == 2L) put(sample.getJSONObject("history").getJSONObject("header"))
                    })
                } else answer(op, body)
            }, Mutex(), "android-abcd2345", { true })
        try { receive(); fail() } catch (_: IOException) { }
        assertEquals(2L, originals.scan(owner).since)
        assertTrue(find("北门").isEmpty())
        assertEquals(1, originals.retryWrites)
        assertEquals(owner, cache.pendingHistory.value)
        cache = openCache()
        assertEquals(owner, cache.pendingHistory.value)
        failOn = null
        receive()
        assertNull(cache.pendingHistory.value)
        assertEquals(old, find("北门").single().original?.id)
        assertEquals(4L, originals.scan(owner).since)
        assertEquals(1, originals.retryWrites)
    }

    @Test fun theFirstLateImportIntoAnEmptyHubAlsoRefreshesItsHistoricalTitle() = runBlocking {
        projection()
        val snap = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        cache.checkpointText(snap, TextScan(daysDone = true))
        val header = sample.getJSONObject("history").getJSONObject("header")
        val day = LocalDate.parse(header.getString("date"))
        backfillSharedText(cache, snap, { op, body ->
            if (op == "history.shared" && body.getString("kind") == "records")
                JSONObject().put("through", 1).put("records", JSONArray().put(header))
            else answer(op, body)
        }, Mutex(), "android-abcd2345", { true })
        assertEquals(old, find("北门").single().original?.id)
        assertTrue(cache.snapshots.value.days.containsKey(day))
        assertEquals(0, originals.retryWrites)
        assertNull(cache.pendingHistory.value)
    }

    @Test fun anInterruptedOldDayRemainsIncompleteWhenItsTextIsAlreadyHere() = runBlocking {
        projection()
        val snap = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        cache.checkpointText(snap, TextScan(since = 2, daysDone = true))
        val header = sample.getJSONObject("history").getJSONObject("header")
        val date = LocalDate.parse(header.getString("date"))
        var offline = true
        var dayReads = 0
        suspend fun receive() = backfillSharedText(cache,
            requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL)), { op, body ->
                when {
                    op == "records.get" -> answer(op, body)
                    body.getString("kind") == "records" ->
                        JSONObject().put("through", 3).put("records", JSONArray().put(header))
                    offline -> throw IOException("lost connection before the title")
                    else -> { dayReads++; answer(op, body) }
                }
            }, Mutex(), "android-abcd2345", { true })
        try { receive(); fail() } catch (_: IOException) { }
        cache = openCache()
        assertEquals(old, find("北门").single().original?.id)
        assertFalse(cache.snapshots.value.days.containsKey(date))
        assertEquals(owner, cache.pendingHistory.value)
        offline = false
        receive()
        assertTrue(cache.snapshots.value.days.containsKey(date))
        assertNull(cache.pendingHistory.value)
        assertEquals(1, requests.count { it == old })
        assertEquals(1, dayReads)
    }

    @Test fun aFailedRetryMarkerDoesNotEraseLastWeeksOfflineSearch() = runBlocking {
        projection()
        backfill()
        val snapshot = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        timeline.beforeWrite = { throw IOException("disk unavailable") }
        try { cache.retryArchivedDays(snapshot, setOf(LocalDate.parse("2025-04-02"))) } catch (_: IOException) { }
        timeline.beforeWrite = {}
        cache = openCache()
        assertEquals(old, find("北门").single().original?.id)
        assertEquals(4L, originals.scan(owner).since)
    }

    @Test fun anInterruptedFirstPullIsDistinctFromAnOldComputerOrALostGrant() {
        projection(supported = false)
        assertNull(cache.pendingHistory.value)
        projection()
        assertEquals(owner, cache.pendingHistory.value)
        cache = openCache()
        assertEquals(owner, cache.pendingHistory.value)
        // A page from the relay doesn't advertise direct history.
        projection(supported = false)
        assertEquals(owner, cache.pendingHistory.value)
        TimelineSync(cache).role("collect")
        assertNull(cache.pendingHistory.value)
        assertNull(openCache().pendingHistory.value)
    }

    @Test fun aLastPageWithoutMatchesSettlesTheWarningWithoutRepeatingTheSearch() = runBlocking {
        projection()
        val snapshot = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        suspend fun page() = backfillSharedText(cache, snapshot, { op, body ->
            assertEquals("history.shared", op)
            if (body.getString("kind") == "days") JSONObject().put("days", JSONArray())
            else JSONObject().put("records", JSONArray()).put("through", 8)
                .put("next_cursor", if (body.has("cursor")) JSONObject.NULL else "older")
        }, Mutex(), "android-abcd2345", { true }, pageBudget = 1)
        page()
        assertTrue(find("海棠").isEmpty())
        assertTrue(originals.scan(owner).daysDone)
        assertEquals(owner, cache.pendingHistory.value)
        val revision = cache.originalRevision.value
        page()
        assertNull(cache.pendingHistory.value)
        assertEquals(revision, cache.originalRevision.value)
        assertNull(openCache().pendingHistory.value)
    }

    @Test fun aCompletelyEmptyComputerIsFinishedOnlyAfterItsLastDayPage() = runBlocking {
        projection()
        suspend fun page() = backfillSharedText(cache,
            requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL)), { _, body ->
                if (body.getString("kind") == "records") JSONObject().put("records", JSONArray()).put("through", 0)
                else JSONObject().put("days", JSONArray()).put("next_cursor",
                    if (body.optString("before") == "2025-01-01") JSONObject.NULL else "2025-01-01")
            }, Mutex(), "android-abcd2345", { true }, pageBudget = 1)
        page()
        cache = openCache()
        assertEquals(owner, cache.pendingHistory.value)
        page()
        assertNull(cache.pendingHistory.value)
        val previous = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        cache.bind("other:android-new")
        assertFalse(cache.checkpointText(previous, TextScan(cursor = "stale")))
        assertNull(cache.pendingHistory.value)
    }

    private fun withdraw(id: String, seq: Int = 2) {
        val change = JSONObject().put("kind", "record_gone").put("id", id).put("op", "delete").put("seq", seq)
        cache.apply(1, seq.toLong(), JSONArray().put(change))
    }

    private fun syntheticDay(age: Int, count: Int = 24): JSONObject {
        val date = now.atZone(ZoneOffset.UTC).toLocalDate().minusDays(age.toLong())
        val items = JSONArray()
        repeat(count) { index ->
            val id = "r-$age-$index"
            items.put(JSONObject().put("id", id).put("title", "展厅交接").put("excerpt", "核对入口的展柜编号。")
                .put("t_start", "${date}T08:00:00Z").put("sources", JSONArray(listOf("manual.note")))
                .put("devices", JSONArray(listOf("mac"))).put("record_ids", JSONArray(listOf(id))).put("late", true))
        }
        return JSONObject().put("date", date.toString()).put("drafts", items)
            .put("day_start", "${date}T00:00:00Z").put("day_end", "${date.plusDays(1)}T00:00:00Z")
    }

    @Test fun sixMonthsOfBackfillDoNotKeepReencryptingTheSameRecentMonth() {
        val hot = (0 until 30).map { age ->
            val row = syntheticDay(age)
            JSONObject().put("kind", "day").put("seq", age + 2).put("op", "upsert")
                .put("id", row.getString("date")).put("data", row)
        }
        cache.apply(1, 31, JSONArray(hot))
        val snapshot = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        var writes = 0
        timeline.beforeWrite = { writes++ }
        for (batch in (30 until 180).chunked(4)) {
            assertTrue(cache.saveArchivedDays(snapshot, cache.cursor, batch.map { syntheticDay(it) }, emptySet()))
        }
        val reopened = openCache()
        assertEquals(180, reopened.snapshots.value.days.size)
        assertEquals(180 * 24, reopened.snapshots.value.days.values.sumOf { it.drafts.size })
        assertEquals(30, timeline.state!!.getJSONObject("days").length())
        assertEquals(1, writes)
    }

    @Test fun bulkWithdrawalsKeepSurvivingActivitiesAndRespectNewerDayReplacements() {
        val snapshot = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        val full = syntheticDay(80, 180)
        val date = LocalDate.parse(full.getString("date"))
        assertTrue(cache.saveArchivedDays(snapshot, cache.cursor, listOf(full), emptySet()))
        val changes = JSONArray()
        repeat(150) { i ->
            changes.put(JSONObject().put("seq", i + 2).put("kind", "record_gone").put("id", "r-80-$i"))
        }
        cache.apply(1, 151, changes)
        assertEquals(30, openCache().snapshots.value.days.getValue(date).drafts.size)
        val revised = syntheticDay(80, 2)
        val upsert = JSONObject().put("kind", "day").put("seq", 153).put("op", "upsert")
            .put("id", date.toString()).put("data", revised)
        val sequence = JSONArray().put(JSONObject().put("kind","record_gone").put("id","r-80-0").put("seq", 152))
            .put(upsert).put(JSONObject().put("kind","record_gone").put("id","r-80-1").put("seq", 154))
        cache.apply(1, 154, sequence)
        assertEquals("r-80-0", openCache().snapshots.value.days.getValue(date).drafts.single().id)
    }

    @Test fun resumesAtFirstUnfinishedPageAndSearchesAcrossYearsWithoutASummary() = runBlocking {
        failOn = old
        try { backfill(); fail() } catch (_: IOException) { }
        assertEquals("before", originals.scan(owner).cursor)
        assertTrue(find("北门").isEmpty())
        assertEquals(owner, cache.pendingHistory.value)
        assertEquals(recent, find("核对标签").single().original?.id)
        assertTrue(find("图纸正文").isEmpty())
        assertEquals(screen, find("风车图纸").single().original?.id)
        requests.clear()
        cache = openCache()
        assertEquals(owner, cache.pendingHistory.value)
        failOn = null
        backfill()
        assertEquals(listOf("list:before", old), requests)
        assertNull(originals.scan(owner).cursor)
        assertNull(cache.pendingHistory.value)
        cache = openCache()
        val day = LocalDate.parse("2025-03-01")
        assertEquals("展厅交接", cache.snapshots.value.localDays(now, ZoneOffset.UTC).getValue(day).entries.single().item.title)
        assertEquals(setOf(day), originals.archivedDays(owner).keys)
        assertEquals(0, timeline.read(owner)!!.getJSONObject("days").length())
        val hit = find("北门").single()
        assertEquals("2025-03-01", hit.date.toString())
        assertEquals(old, hit.original?.id)
        assertNull(hit.segment)
        val stored = cache.readOriginals(owner, setOf(old), TimelineOriginalAccess.DETAIL).single()
        assertEquals("北门", stored.body.substring(requireNotNull(hit.original?.bodyRange)))
        assertTrue(cache.readOriginals(owner, setOf(old), TimelineOriginalAccess.ASK).isEmpty())
        assertTrue(find("东门").isEmpty())
        assertTrue(find("仅自己").isEmpty())
        requests.clear()
        backfill()
        assertEquals(listOf("list:"), requests)
    }

    @Test fun aCorrectionAndAnInterruptedCheckDoNotEraseUnsentEdits() = runBlocking {
        backfill()
        withdraw(old)
        backfill()
        assertEquals(old, find("北门").single().original?.id)
        assertTrue(confirmedGone.isEmpty())
        withdraw(old, 3)
        unavailable += old
        failOn = old
        try { backfill(); fail() } catch (_: IOException) { }
        assertTrue(confirmedGone.isEmpty())
        beforeReply = { route = false }
        failOn = null
        backfill()
        assertTrue(confirmedGone.isEmpty())
        beforeReply = {}
        route = true
        backfill()
        assertEquals(setOf(old), confirmedGone)
        assertTrue(find("北门").isEmpty())
    }

    @Test fun withdrawalIsAppliedBeforeTheNextDirectConnectionAndNeverReplaysAnOldPage() = runBlocking {
        backfill()
        withdraw(old)
        assertTrue(find("北门").isEmpty())
        assertEquals(owner, cache.pendingHistory.value)
        assertTrue(owner to old !in originals.records)
        assertTrue(originals.archivedDays(owner).isEmpty())
        unavailable += old
        cache = openCache()
        requests.clear()
        backfill()
        assertEquals(old, requests.first())
        assertTrue(find("北门").isEmpty())
        assertTrue(originals.withdrawn(owner).isEmpty())
        assertTrue(cache.snapshots.value.days.isEmpty())
        assertNull(cache.pendingHistory.value)
        withdraw(recent, 3)
        beforeReply = { if (recent in it) withdraw(recent, 4) }
        backfill()
        assertTrue(find("核对标签").isEmpty())
        beforeReply = {}
        backfill()
        assertEquals(recent, find("核对标签").single().original?.id)
        TimelineSync(cache).role("collect")
        assertTrue(originals.records.isEmpty())
        assertEquals(TextScan(), originals.scan(owner))
        assertTrue(find("核对标签").isEmpty())
    }

    @Test fun withdrawingOneOldNotePreservesOtherActivitiesAndRepairsTheDayAfterRestart() = runBlocking {
        val day = sample.getJSONObject("history").getJSONObject("day")
        val drafts = day.getJSONArray("drafts")
        val sibling = JSONObject(drafts.getJSONObject(0).toString())
            .put("id", "sibling").put("record_ids", JSONArray().put("paper")).put("excerpt", "纸花放在侧门。")
        drafts.put(sibling)
        backfill()
        val date = LocalDate.parse(day.getString("date"))
        withdraw(old)
        assertEquals(listOf("sibling"), cache.snapshots.value.days[date]?.drafts?.map { it.id })
        assertTrue(find("北门").isEmpty())
        cache = openCache()
        backfill()
        assertEquals(listOf("history-1", "sibling"), cache.snapshots.value.days[date]?.drafts?.map { it.id })
        assertEquals(old, find("北门").single().original?.id)
    }

    @Test fun anUnreferencedOriginalCannotDefeatALocalTombstoneAfterRestart() = runBlocking {
        backfill()
        assertEquals(recent, find("核对标签").single().original?.id)
        deleted.add(recent)
        cache = openCache()
        assertTrue(find("核对标签").isEmpty())
        assertTrue(cache.readOriginals(owner, setOf(recent), TimelineOriginalAccess.DETAIL).isEmpty())
        assertFalse(owner to recent in originals.records)
    }

    @Test fun interruptedDownloadWithdrawsAnObsoleteVersionAsSoonAsItsHeaderArrives() = runBlocking {
        val stale = TimelineOriginal(old, "manual.note", "原先位置", "东门", now, cacheable = true, versionId = old)
        originals.replace(owner, setOf(old), listOf(stale), shared = true)
        failOn = old
        try { backfill(); fail() } catch (_: IOException) { }
        assertTrue(find("东门").isEmpty())
        cache = openCache()
        failOn = null
        backfill()
        assertEquals(old, find("北门").single().original?.id)
    }

    @Test fun aPartialPreviewAndLocalDeletionDoNotBecomeCompleteSharedRecords() = runBlocking {
        val preview = TimelineOriginal(old, "manual.note", "清单", "很长的预览", now, cacheable = true, bodyTruncated = true)
        originals.replace(owner, setOf(old), listOf(preview))
        deleted += recent
        backfill(pages = 1)
        assertFalse(requests.contains(recent))
        assertTrue(find("核对标签").isEmpty())
        assertEquals("before", originals.scan(owner).cursor)
        backfill()
        assertTrue(requests.contains(old))
        assertEquals(old, find("北门").single().original?.id)
        assertTrue(find("很长的预览").isEmpty())
    }

    @Test fun cancelledRouteAndChangedOwnerCannotReceiveALateResponse() = runBlocking {
        beforeReply = { route = false }
        backfill()
        assertTrue(originals.records.isEmpty())
        assertEquals(TextScan(), originals.scan(owner))
        route = true
        beforeReply = { cache.bind("new:owner") }
        backfill()
        assertTrue(originals.records.isEmpty())
        assertEquals(TextScan(), originals.scan(owner))
    }

    @Test fun oldVersionAndInterruptedBodiesCannotBecomeCurrentOnDisk() = runBlocking {
        val stale = TimelineOriginal(old, "manual.note", "原先位置", "东门", now, cacheable = true, versionId = old)
        originals.replace(owner, setOf(old), listOf(stale), shared = true)
        backfill()
        val current = cache.readOriginals(owner, setOf(old), TimelineOriginalAccess.DETAIL).single()
        assertEquals(rows[1].getString("id"), current.versionId)
        assertEquals(current.versionId, decodeOriginal(current.encode()).versionId)
        assertTrue(find("东门").isEmpty())
        cache.clear()
        cache.apply(1, 1, JSONArray())
        val truncated: TimelineRequest = { op, args ->
            answer(op, args).also { page ->
                if (op == "records.get") page.getJSONArray("records").objects().forEach { it.put("body_truncated", true) }
            }
        }
        backfillSharedText(cache, requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL)),
            truncated, Mutex(), "android-abcd2345", { true })
        assertEquals(TextScan(), originals.scan(owner))
        assertTrue(originals.records.isEmpty())
    }

    @Test fun lateImportsRetryOnlyOversizedDateGroupsBeforeSavingTheWatermark() = runBlocking {
        originals.checkpoint(owner, TextScan(since = 2, daysDone = true))
        val groups = mutableListOf<List<String>>()
        val dates = listOf("2023-02-01", "2024-03-02", "2025-03-01")
        val reply: TimelineRequest = { op, body ->
            if (op == "history.shared" && body.getString("kind") == "days") {
                val requested = body.getJSONArray("dates").strings()
                groups += requested
                if (requested.size > 1) throw DeviceStatus(413, op)
                assertEquals(2L, originals.scan(owner).since)
                JSONObject().put("days", JSONArray())
            } else if (op == "history.shared") {
                val headers = listOf(old, recent, screen).mapIndexed { index, id ->
                    JSONObject().put("source", "manual.note").put("id", id).put("version_id", id).put("date", dates[index])
                }
                JSONObject().put("records", JSONArray(headers)).put("through", 5)
            } else answer(op, body)
        }
        backfillSharedText(cache, requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL)),
            reply, Mutex(), "android-abcd2345", { true })
        assertEquals(dates, groups.filter { it.size == 1 }.flatten())
        assertEquals(5L, originals.scan(owner).since)
    }

    @Test fun aForegroundReadCannotLoseTheRepairForWithdrawnHistoricalText() = runBlocking {
        backfill()
        withdraw(old)
        val snapshot = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        val fresh = readTimelineOriginals(setOf(old), localDevice = "android-abcd2345", send = ::answerWithoutPrefetch)
        cache.saveOriginals(snapshot, setOf(old), fresh)
        cache = openCache()
        backfill()
        assertEquals(old, find("北门").single().original?.id)
    }

    private fun answerWithoutPrefetch(op: String, body: JSONObject) =
        answer(op, body.put("exclude_body_sources", JSONArray().put("mac.screen")))

    @Test fun aQuietSyncSkipsOldHeadersAndOnlyDownloadsTheOtherPhonesTranscript() = runBlocking {
        val audio = sample.getJSONArray("audio").objects()
        val since = mutableListOf<Long>()
        val requested = mutableSetOf<String>()
        val send: TimelineRequest = { op, body ->
            if (op == "history.shared" && body.getString("kind") == "days") JSONObject().put("days", JSONArray())
            else {
            val reply = if (op == "history.shared") {
                since += body.getLong("since")
                if (since.last() > 0) emptyList() else audio.map { JSONObject(it.toString()).apply {
                    remove("body"); put("version_id", getString("id"))
                } }
            } else {
                val ids = body.getJSONArray("ids").strings()
                requested += ids
                audio.filter { it.getString("id") in ids }.map { JSONObject(it.toString()).put("cacheable", true) }
            }
            JSONObject().put("records", JSONArray(reply)).put("through", 2)
            }
        }
        val snapshot = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
        repeat(2) { backfillSharedText(cache, snapshot, send, Mutex(), "android-abcd2345", { true }) }
        assertEquals(listOf(0L, 2L), since)
        assertEquals(setOf(audio[1].getString("id")), requested)
        assertEquals(audio[1].getString("id"), find("紫色花盆").single().original?.id)
        assertTrue(find("本机有纸卡").isEmpty())
    }
}
