package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.ReclaimedSpace
import java.io.File
import java.time.LocalDate
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId

class TimelineSyncTest {
    private val today = LocalDate.parse("2026-11-24")
    private val taipei = ZoneId.of("Asia/Taipei")
    private val tokyo = ZoneId.of("Asia/Tokyo")
    private val disk = MemoryDisk()
    private val cache = TimelineCache(disk, zone = { taipei }) { today }.apply { bind("test-hub:test-phone") }
    private val sync = TimelineSync(cache)

    @Test fun originalKeepsItsOffsetTimestampWhenTheBodySpansPages() = runBlocking {
        val start = Instant.parse("2026-11-24T10:17:00Z")
        val rows = readTimelineOriginals(setOf("example")) { _, request ->
            val first = !request.has("cursor")
            val row = JSONObject().put("id", "example").put("source", "mac.wechat")
                .put("title", "虚构展览").put("t_start", "2026-11-24T18:17:00+08:00").put("body", if (first) "展览将在" else "周六开幕")
            JSONObject().put("records", JSONArray(listOf(row))).apply { if (first) put("next_cursor", "next") }
        }
        assertEquals(start, rows.single().start)
        assertEquals("展览将在周六开幕", rows.single().body)
        // The detail list keys rows by record ID, so a retracted original doesn't shift its neighbours' identity.
        assertEquals("example", rows.single().id)
    }

    // Text corrected on the computer kept its old wording on the phone (0.10.1).
    @Test fun originalShowsItsLatestCorrection() = runBlocking {
        fun version(id: String, time: String, body: String) = JSONObject().put("id", id).put("t_start", time).put("body", body)
        val rows = readTimelineOriginals(setOf("example")) { _, request ->
            assertTrue(request.getBoolean("include_corrections"))
            val original = version("example", "2026-11-24T18:17:00+08:00", "展览将在周六开幕").put("source", "mac.wechat")
            val corrections = listOf(version("second", "2026-11-24T20:00:00+08:00", "展览将在"), version("first", "2026-11-24T19:00:00+08:00", "展览改到"),
                version("second", "2026-11-24T20:00:00+08:00", "周日开幕"))
            JSONObject().put("records", JSONArray(listOf(original) + corrections.map { JSONObject().put("id", "example").put("corrections", JSONArray(listOf(it))) }))
        }
        assertEquals("展览将在周日开幕", rows.single().body)
        assertEquals(Instant.parse("2026-11-24T10:17:00Z"), rows.single().start)
    }

    @Test fun askCitationReadsThePinnedVersionAndNeverSubstitutesAnotherVersion() = runBlocking {
        val root = JSONObject().put("id", "paper").put("source", "mac.wechat")
            .put("t_start", "2026-11-24T18:17:00+08:00").put("body", "选灰色样纸")
        val version = JSONObject().put("id", "blue-paper").put("t_start", "2026-11-24T18:45:00+08:00")
            .put("body", "选灰蓝色样纸")
        val private = JSONObject().put("id", "private-paper").put("redacted_private", true)
        val corrected = JSONObject().put("id", "paper").put("corrections", JSONArray(listOf(version, private)))
        val sender: TimelineRequest = { op, body ->
            assertEquals("records.get", op)
            assertEquals("paper", body.getJSONArray("ids").getString(0))
            JSONObject().put("records", JSONArray(listOf(root, corrected)))
        }
        assertEquals("选灰色样纸", readTimelineOriginals(setOf("paper"), pinnedVersion = "paper", send = sender).single().body)
        assertEquals("选灰蓝色样纸", readTimelineOriginals(setOf("paper"), pinnedVersion = "blue-paper", send = sender).single().body)
        assertTrue(readTimelineOriginals(setOf("paper"), pinnedVersion = "private-paper", send = sender).isEmpty())
        assertTrue(readTimelineOriginals(setOf("paper"), pinnedVersion = "removed-paper", send = sender).isEmpty())
    }

    @Test fun remoteMacOriginalAppliesSharedRelistenLinesToItsVersionAcrossPages() = runBlocking {
        val examples = JSONObject(File("../../schema/fixtures/conversation-language.json").readText())
            .getJSONArray("relisten_application").objects()
        for (example in examples) {
            val original = example.getString("body")
            val edits = example.getJSONArray("lines").objects()
            val splitEdits = if (edits.size > 1) 1 else 0
            val split = if (splitEdits == 1) {
                original.split('\n').take(edits.first().getInt("line_index") + 1).joinToString("\n").length + 1
            } else original.indexOf('\n') + 1
            val rows = readTimelineOriginals(setOf("night-market")) { op, request ->
                assertEquals("records.get", op)
                val next = request.has("cursor")
                val version = JSONObject().put("id", "privacy-revision").put("t_start", "2026-11-24T20:00:00+08:00")
                    .put("body", if (next) original.substring(split) else original.substring(0, split))
                if (edits.isNotEmpty()) {
                    val matchesRevision = next || splitEdits > 0
                    val pageEdits = when {
                        next -> edits.drop(splitEdits)
                        matchesRevision -> edits.take(splitEdits)
                        else -> listOf(JSONObject().put("line_index", 0).put("collapsed", true))
                    }
                    version.put("relisten", JSONObject().put("revision_id", if (matchesRevision) "privacy-revision" else "other-revision")
                        .put("lines", JSONArray(pageEdits)))
                }
                val correction = JSONObject().put("id", "night-market").put("corrections", JSONArray(listOf(version)))
                val raw = JSONObject().put("id", "night-market").put("source", "mac.audio")
                    .put("t_start", "2026-11-24T18:17:00+08:00").put("body", original)
                JSONObject().put("records", JSONArray(if (next) listOf(correction) else listOf(raw, correction)))
                    .apply { if (!next) put("next_cursor", "next") }
            }
            val record = rows.single()
            assertEquals(example.getString("name"), original, record.body)
            val applied = readableTranscriptTurns(record.body, record.relisten).map { it.sourceLines.single() to it.line.text }
            val expected = example.getJSONArray("expected").objects().map { it.getInt("line_index") to it.getString("text") }
            assertEquals(example.getString("name"), expected, applied)
        }
    }

    @Test fun staleFooterNeedsFailedRefreshAndClearsAfterEmptySuccessfulPull() = runBlocking {
        val zone = ZoneId.of("Asia/Taipei")
        val first = Instant.parse("2026-11-24T10:00:00Z")
        val later = first.plusSeconds(3601)
        var time = first
        val sync = TimelineSync(cache) { time.toEpochMilli() }
        val page = JSONObject().put("epoch", 1).put("cursor", 1).put("more", false)
            .put("reset", false).put("changes", JSONArray(listOf(day(today, 1))))
        sync.applyPage(page, cache.cursor)

        val restored = TimelineCache(disk, zone = { taipei }) { today }.apply { bind("test-hub:test-phone") }
        assertNull(restored.snapshots.value.staleSync(today, later, zone))
        restored.refreshFailed()
        assertEquals("已过一小时的今天仍应显示同步时刻", first, restored.snapshots.value.staleSync(today, later, zone))
        assertNull(restored.snapshots.value.staleSync(today, first.plusSeconds(3600), zone))
        assertNull(restored.snapshots.value.staleSync(today.minusDays(1), later, zone))

        time = later
        cache.refreshFailed()
        assertEquals(first, cache.snapshots.value.staleSync(today, later, zone))
        sync.pull("view") { operation, _ ->
            if (operation == "projection.pull") page.put("changes", JSONArray()) else JSONObject().put("ok", true)
        }
        assertNull(cache.snapshots.value.staleSync(today, later, zone))
    }

    @Test fun appliesUpsertDeleteRecordGoneAndReset() {
        val yesterday = today.minusDays(1)
        cache.apply(1, 2, JSONArray(listOf(day(today, 1), day(yesterday, 2))))
        assertEquals(setOf(today, yesterday), cache.snapshots.value.days.keys)
        assertEquals("梳理虚构展览", cache.snapshots.value.days[today]?.items?.single()?.title)

        cache.apply(1, 3, JSONArray(listOf(change(3, "day", yesterday.toString()))))
        assertEquals(setOf(today), cache.snapshots.value.days.keys)
        cache.apply(1, 4, JSONArray(listOf(change(4, "record_gone", "fixture-record"))))
        assertTrue(cache.snapshots.value.days.isEmpty())
        assertEquals(4L, disk.state?.getLong("cursor"))

        cache.apply(1, 5, JSONArray(listOf(day(today, 5))))
        assertTrue(sync.push(JSONObject().put("kind", "projection.reset").put("epoch", 2), view = false))
        assertTrue(cache.snapshots.value.days.isEmpty())
        assertNull(disk.state)
        assertEquals(ProjectionCursor(2, 0), cache.cursor)
    }

    @Test fun newEpochReplacesOldSnapshotEvenWhenSequenceGoesBackwards() {
        cache.apply(1, 24, JSONArray(listOf(day(today, 24))))
        val recent = today.minusDays(29)
        cache.apply(2, 2, JSONArray(listOf(day(today.minusDays(30), 1), day(recent, 2))))

        val restarted = TimelineCache(disk, zone = { taipei }) { today }.apply { bind("test-hub:test-phone") }
        assertEquals(setOf(recent), restarted.snapshots.value.days.keys)
        assertEquals(ProjectionCursor(2, 2), restarted.cursor)
        restarted.bind("other-hub:other-phone")
        assertTrue(restarted.snapshots.value.days.isEmpty())
    }

    @Test fun collectAndUnknownRoleNeverPullAndClearExistingCache() = runBlocking {
        for (role in listOf("collect", null)) {
            cache.apply(1, 1, JSONArray(listOf(day(today, 1))))
            sync.pull(role) { _, _ -> error("collect must not pull") }
            assertNull(disk.state)
            assertTrue(cache.snapshots.value.days.isEmpty())
        }
    }

    @Test fun removedDeviceClearsDiskAndView() = runBlocking {
        cache.apply(1, 1, JSONArray(listOf(day(today, 1))))
        val hub = DeviceEnvelope.generate()
        val client = DeviceClient(DeviceEnvelope.public(hub).base64url(), DeviceEnvelope.generate(),
            { DeviceHttpReply(401) }, "android-aebagbaf")
        try {
            sync.pull("view", client::send)
            fail("Expected removal")
        } catch (_: DeviceRemoved) { }
        assertNull(disk.state)
        assertTrue(cache.snapshots.value.days.isEmpty())
    }

    @Test fun resetColdPullUsesThirtyDaysAndAcknowledgesOnlyCommittedProgress() = runBlocking {
        cache.apply(1, 9, JSONArray(listOf(day(today, 9))))
        val requests = mutableListOf<String>()
        sync.pull("view") { op, body ->
            requests += op
            when (requests.size) {
                1 -> JSONObject().put("epoch", 2).put("reset", true).put("more", true)
                2 -> {
                    assertNull(disk.state)
                    assertEquals(30, body.getInt("window_days"))
                    assertEquals(0, body.getInt("cursor"))
                    JSONObject().put("epoch", 2).put("reset", false).put("more", false).put("cursor", 1)
                        .put("changes", JSONArray(listOf(day(today, 1))))
                }
                else -> {
                    assertEquals(disk.state?.getLong("cursor"), body.getLong("cursor"))
                    JSONObject().put("ok", true)
                }
            }
        }
        assertEquals(listOf("projection.pull", "projection.pull", "projection.ack"), requests)
    }

    @Test fun urgentRelayInvalidationRemovesDataWithoutSkippingThePullCursor() {
        cache.apply(1, 1, JSONArray(listOf(day(today, 1))))
        val invalidation = JSONObject().put("kind", "projection.invalidate").put("epoch", 1).put("to_seq", 2)
            .put("items", JSONArray(listOf(change(2, "record_gone", "fixture-record"))))
        assertTrue(sync.push(invalidation, view = false))
        assertEquals(ProjectionCursor(1, 1), cache.cursor)
        assertTrue(cache.snapshots.value.days.isEmpty())
        assertEquals(0, disk.state?.getJSONObject("days")?.length())
    }

    @Test fun relayDeltaCannotAdvanceAcrossGapAndAppliesOnlyWithViewPermission() {
        cache.apply(1, 1, JSONArray(listOf(day(today, 1))))
        val delta = JSONObject().put("kind", "projection.delta").put("epoch", 1)
            .put("from_seq", 2).put("to_seq", 3)
            .put("changes", JSONArray(listOf(change(3, "day", today.toString()))))
        assertFalse(sync.push(delta, view = false))
        assertTrue(sync.push(delta, view = true))
        assertEquals(1L, cache.cursor.seq)
        assertTrue(sync.push(delta.put("from_seq", 1), view = true))
        assertEquals(3L, cache.cursor.seq)
        assertTrue(cache.snapshots.value.days.isEmpty())
    }

    // 回归（2026-11-24 用户反馈：手机上整理过的段和草稿看不出区别）
    @Test fun draftsAreMarkedApartFromOrganizedSegments() {
        val original = day(today, 1)
        val data = original.getJSONObject("data")
        val organized = data.getJSONObject("detail").getJSONArray("items").getJSONObject(0)
        data.put("drafts", JSONArray(listOf(JSONObject(organized.toString()).put("id", "draft"))))
        val localCache = TimelineCache(disk, deletedRecords = { emptySet() }) { today }.apply {
            bind("test-hub:test-phone")
            apply(1, 1, JSONArray(listOf(original)))
        }
        val entries = localCache.snapshots.value.localDays(Instant.parse("2026-11-24T08:00:00Z"), taipei)
            .getValue(today).entries.map { it.item }
        assertEquals(mapOf(organized.getString("id") to false, "draft" to true), entries.associate { it.id to it.draft })
    }

    @Test fun adjacentCanonicalDaysRenderByStartInstantAfterOfflineRestore() {
        val third = LocalDate.parse("2026-12-03")
        val fourth = third.plusDays(1)
        val before = item("earlier", "2026-12-03T23:45:00+09:00", "场地已定。这里不用写进概述。")
        val phone = item("phone", "2026-12-04T00:30:00+09:00", "确认名单", "android-test")
            .put("t_end", "2026-12-04T01:21:00+09:00").put("active_seconds", 2460)
        val mac = item("mac", "2026-12-04T00:30:00+09:00", "整理海报。", "mac-test")
        val midnight = item("midnight", "2026-12-04T01:00:00+09:00", "修改展签。")
        cache.apply(1, 2, JSONArray(listOf(
            day(third, 1, "+09:00", "旧日整天概述", listOf(before)),
            day(fourth, 2, "+09:00", "中枢第四日整天概述", listOf(phone, mac, midnight)),
        )))
        val restored = TimelineCache(disk, zone = { taipei }) { fourth }.apply { bind("test-hub:test-phone") }
        val now = Instant.parse("2026-12-04T04:00:00Z")
        val snapshot = restored.snapshots.value
        val androidDays = snapshot.localDays(now, taipei)
        val androidThird = androidDays.getValue(third)
        assertEquals(listOf("earlier", "mac", "phone"), androidThird.entries.map { it.item.id })
        assertEquals("场地已定。整理海报。确认名单。", androidThird.overview)
        assertEquals(listOf("midnight"), androidDays.getValue(fourth).entries.map { it.item.id })
        assertEquals(listOf("phone"), androidThird.entries.filter { it.item.matchesDevice("android") }.map { it.item.id })
        val tokyoFourth = snapshot.localDays(now, tokyo).getValue(fourth)
        assertEquals(listOf("mac", "phone", "midnight"), tokyoFourth.entries.map { it.item.id })
        // 当天概述到夜里才写：今天还没过完时不显示，过完后才用中枢写好的那份。
        assertNull(tokyoFourth.overview)
        assertEquals("中枢第四日整天概述",
            snapshot.localDays(Instant.parse("2026-12-04T15:00:00Z"), tokyo).getValue(fourth).overview)
        assertEquals(androidThird.entries.last().key, tokyoFourth.entries[1].key)
        assertEquals(setOf("phone-record"), tokyoFourth.entries[1].item.recordIds)
        val stored = disk.state!!.getJSONObject("days").getJSONObject(fourth.toString())
            .getJSONObject("detail").getJSONArray("items").getJSONObject(0)
        assertEquals("2026-12-04T01:21:00+09:00", stored.getString("t_end"))
        assertEquals(2460, stored.getInt("active_seconds"))
        assertEquals(ProjectionCursor(1, 2), restored.cursor)

        restored.invalidate(1, 3, JSONArray(listOf(change(3, "day", fourth.toString()))))
        assertEquals(listOf("earlier"), restored.snapshots.value.localDays(now, taipei).getValue(third).entries.map { it.item.id })
        assertEquals(ProjectionCursor(1, 2), restored.cursor)
        TimelineSync(restored).role("collect")
        assertTrue(restored.snapshots.value.localDays(now, taipei).isEmpty())
        assertNull(disk.state)
    }

    @Test fun draftCanBelongToLocalYesterdayUntilTheCanonicalDayEnds() {
        val third = LocalDate.parse("2026-12-03")
        val fourth = third.plusDays(1)
        val draft = item("draft", "2026-12-03T22:45:00+08:00", "一条草稿")
        cache.apply(1, 1, JSONArray(listOf(day(third, 1, "+08:00", null, emptyList(), listOf(draft)))))
        val now = Instant.parse("2026-12-03T15:30:00Z")
        assertEquals(fourth, now.atZone(tokyo).toLocalDate())
        val yesterday = cache.snapshots.value.localDays(now, tokyo).getValue(third)
        val draftKey = yesterday.entries.single().key
        assertTrue(yesterday.entries.single().item.draft)
        assertNull(yesterday.overview)
        val expire = Instant.parse("2026-12-03T16:00:00Z")
        val restored = TimelineCache(disk, zone = { tokyo }) { fourth }.apply { bind("test-hub:test-phone") }
        assertTrue(restored.snapshots.value.localDays(expire, tokyo).isEmpty())
        assertTrue(restored.snapshots.value.localDays(expire.plusSeconds(8 * 3600), taipei).isEmpty())

        val polished = item("draft", "2026-12-03T22:46:00+08:00", "已定场地")
        cache.apply(1, 2, JSONArray(listOf(day(third, 2, "+08:00", null, listOf(polished), listOf(draft)))))
        val replaced = cache.snapshots.value.localDays(now, tokyo).getValue(third)
        assertEquals(draftKey, replaced.entries.single().key)
        assertFalse(replaced.entries.single().item.draft)
        assertEquals("已定场地。", replaced.overview)
    }

    @Test fun draftsFollowTheSharedExamples() {
        val example = JSONObject(File("../../schema/fixtures/day-drafts.json").readText())
        val zone = ZoneId.of(example.getString("zone"))
        val date = LocalDate.parse(example.getJSONObject("day").getString("date"))
        val cache = TimelineCache(disk, zone = { zone }) { date }.apply { bind("test-hub:test-phone") }
        cache.apply(1, 1, JSONArray(listOf(change(1, "day", date.toString()).put("op", "upsert").put("data", example.getJSONObject("day")))))
        for (sample in example.getJSONArray("cases").objects()) {
            val shown = cache.snapshots.value.localDays(OffsetDateTime.parse(sample.getString("now")).toInstant(), zone)
            assertEquals(sample.getString("name"), sample.getJSONArray("expected").let { ids -> (0 until ids.length()).map(ids::getString) },
                shown[date]?.entries?.map { it.item.id })
        }
        // Reported by a user: a day read as a column of the same "Conversation" title.
        for (sample in example.getJSONArray("listed").objects()) {
            val expected = sample.getJSONObject("expected")
            val stored = JSONObject(example.getJSONObject("day").getJSONArray("drafts").getJSONObject(0).toString())
                .put("title", sample.getString("title")).put("excerpt", sample.getString("excerpt"))
            val draft = listOf(stored).items(draft = true).single()
            assertEquals(sample.getString("name"), expected.getString("title"), draft.quotedTitle ?: draft.title)
            assertEquals(sample.getString("name"), expected.getString("description"), draft.description.takeIf { draft.quotedTitle == null }.orEmpty())
            assertNull(sample.getString("name"), listOf(stored).items().single().quotedTitle)
        }
    }

    @Test fun repeatedIdsAcrossCanonicalDaysOnlyDeduplicateCopiesAtTheSameInstant() {
        val third = LocalDate.parse("2026-12-03")
        val fourth = third.plusDays(1)
        val first = item("meeting", "2026-12-03T23:30:00+09:00", "先核对清单")
        val second = item("meeting", "2026-12-04T00:00:00+09:00", "继续讨论")
        val copy = item("meeting", "2026-12-03T23:30:00+09:00", "重复草稿")
        cache.apply(1, 2, JSONArray(listOf(
            day(third, 1, "+09:00", null, listOf(first)),
            day(fourth, 2, "+09:00", null, listOf(second), listOf(copy)),
        )))
        val local = cache.snapshots.value.localDays(Instant.parse("2026-12-03T15:20:00Z"), taipei).getValue(third)
        assertEquals(listOf("先核对清单", "继续讨论"), local.entries.map { it.item.description })
        assertEquals(2, local.entries.map { it.key }.distinct().size)

        cache.apply(1, 3, JSONArray(listOf(day(fourth, 3, "+09:00", null, emptyList(), listOf(copy)))))
        val copies = cache.snapshots.value.localDays(Instant.parse("2026-12-03T15:20:00Z"), taipei).getValue(third)
        assertEquals("先核对清单", copies.entries.single().item.description)
        assertFalse(copies.entries.single().item.draft)
    }

    @Test fun bothZonesUseTheSameSavedEditForARepublishedOccurrence() {
        val third = LocalDate.parse("2026-12-03")
        val fourth = third.plusDays(1)
        val saved = item("harbor", "2026-12-03T23:30:00+08:00", "已修正的巡检结果")
        val duplicate = item("harbor", "2026-12-04T00:30:00+09:00", "旧副本")
        // The earlier owner was written before day bounds were saved.
        cache.apply(1, 2, JSONArray(listOf(
            day(fourth, 2, "+09:00", null, listOf(duplicate)), day(third, 1, null, null, listOf(saved)),
        )))
        val now = Instant.parse("2026-12-03T16:00:00Z")
        for ((zone, date) in listOf(taipei to third, tokyo to fourth)) {
            val entry = cache.snapshots.value.localDays(now, zone).getValue(date).entries.single()
            assertEquals(third, entry.canonicalDate)
            assertEquals("已修正的巡检结果", entry.item.description)
        }
    }

    @Test fun legacyCacheInfersAnOffsetAndUncertainCoverageDoesNotReuseCanonicalOverview() {
        val end = today.plusDays(1)
        val draft = item("old-draft", "${today}T23:15:00+08:00", "草稿")
        val legacy = day(today, 1, null, "旧概述", listOf(item("old", "${today}T08:00:00+08:00", "确定路线")), listOf(draft))
        val overviewOnly = day(end, 2, null, "未知范围的旧概述", emptyList())
        cache.apply(1, 2, JSONArray(listOf(legacy, overviewOnly)))
        val restored = TimelineCache(disk, zone = { taipei }) { today }.apply { bind("test-hub:test-phone") }
        val now = Instant.parse("2026-11-24T15:30:00Z")
        val snapshot = restored.snapshots.value
        assertNull(snapshot.localDays(now, taipei).getValue(today).overview)
        val dayOver = Instant.parse("2026-11-24T16:00:00Z")
        assertEquals("旧概述", snapshot.localDays(dayOver, taipei).getValue(today).overview)
        assertEquals("确定路线。", snapshot.localDays(now, tokyo).getValue(today).overview)
        assertTrue(snapshot.localDays(now, tokyo).getValue(end).entries.single().item.draft)
        assertFalse(end in snapshot.localDays(Instant.parse("2026-11-24T16:00:00Z"), tokyo))
        assertFalse(end in snapshot.localDays(now, taipei))

        val mixed = listOf(item("old", "${today}T08:00:00+08:00", "确定路线"),
            item("other-offset", "${today}T10:00:00+09:00", "发出通知"))
        cache.apply(1, 3, JSONArray(listOf(day(today, 3, null, "旧概述", mixed))))
        assertNull(cache.snapshots.value.localDays(now, taipei).getValue(today).overview)
        assertEquals("确定路线。发出通知。", cache.snapshots.value.localDays(dayOver, taipei).getValue(today).overview)
    }

    @Test fun matchingDstRangeKeepsWrittenOverviewOnlyWithoutRowsFromAnotherCanonicalDay() {
        val date = LocalDate.parse("2026-11-01")
        val end = Instant.parse("2026-11-02T05:00:00Z")
        val zone = ZoneId.of("America/New_York")
        val first = item("first", "2026-11-01T01:30:00-04:00", "Tell Dr. Li the vote passed. This need not be repeated.")
        val second = item("second", "2026-11-01T01:30:00-05:00", "Tell Dr. Li the vote passed.")
        val day = day(date, 1, "-04:00", "Saved 25-hour overview", listOf(first, second))
        day.getJSONObject("data").put("day_end", "2026-11-02T00:00:00-05:00")
        cache.apply(1, 1, JSONArray(listOf(day)))
        assertEquals("Saved 25-hour overview", cache.snapshots.value.localDays(end, zone).getValue(date).overview)

        val midnight = item("last", "2026-11-02T04:59:59Z", "", title = "Closing remarks")
        val next = day(date.plusDays(1), 2, "+00:00", null, listOf(midnight))
        cache.apply(1, 2, JSONArray(listOf(next)))
        val mixed = cache.snapshots.value.localDays(end, zone).getValue(date)
        assertEquals(listOf("first", "second", "last"), mixed.entries.map { it.item.id })
        assertEquals("Tell Dr. Li the vote passed. Closing remarks.", mixed.overview)
    }

    @Test fun legacyOffsetBeforeADstChangeDoesNotProveTheWholeDayOrExtendDrafts() {
        val date = LocalDate.parse("2026-03-08")
        val zone = ZoneId.of("America/Lima")
        val cache = TimelineCache(disk, zone = { zone }) { date }.apply { bind("test-hub:test-phone") }
        val beforeSwitch = "2026-03-08T01:10:00-05:00"
        val polished = item("polished", beforeSwitch, "Confirmed lighting")
        val draft = item("draft", beforeSwitch, "A new note")
        cache.apply(1, 1, JSONArray(listOf(day(date, 1, null, "Maybe a 23-hour day", listOf(polished), listOf(draft)))))
        val endInNewYork = Instant.parse("2026-03-09T04:00:00Z")
        val snapshot = cache.snapshots.value
        val live = snapshot.localDays(endInNewYork.minusSeconds(1), zone).getValue(date)
        assertNull(live.overview)
        assertEquals("Confirmed lighting.", snapshot.localDays(Instant.parse("2026-03-09T05:00:00Z"), zone).getValue(date).overview)
        assertTrue(live.entries.any { it.item.draft })
        val expired = snapshot.localDays(endInNewYork, zone).getValue(date)
        assertEquals(listOf("polished"), expired.entries.map { it.item.id })
    }

    @Test fun oldestLocalDayCanStillUseThePreviousCanonicalEntity() {
        val oldest = today.minusDays(29)
        val previous = oldest.minusDays(1)
        val zone = ZoneId.of("Asia/Tokyo")
        val cache = TimelineCache(disk, zone = { zone }) { today }.apply { bind("test-hub:test-phone") }
        val row = item("edge", "${previous}T23:30:00+08:00", "补录展览")
        cache.apply(1, 1, JSONArray(listOf(day(previous, 1, "+08:00", null, listOf(row)))))
        assertEquals(setOf(previous.toString()), disk.state!!.getJSONObject("days").keys().asSequence().toSet())
        val now = today.atStartOfDay(zone).toInstant()
        assertEquals("edge", cache.snapshots.value.localDays(now, zone).getValue(oldest).entries.single().item.id)
    }

    @Test fun todayShowsNoStitchedOverviewButKeepsOneTheHubClosed() {
        val rows = listOf(item("bed", "${today}T10:00:00+08:00", "核对了苗床。"))
        val now = Instant.parse("2026-11-24T12:00:00Z")
        cache.apply(1, 1, JSONArray(listOf(day(today, 1, "+08:00", "白天写的旧概述", rows))))
        assertNull(cache.snapshots.value.localDays(now, taipei).getValue(today).overview)
        val closed = day(today, 2, "+08:00", "收尾写好的概述", rows)
        closed.getJSONObject("data").getJSONObject("detail").put("overview_closed", true)
        cache.apply(1, 2, JSONArray(listOf(closed)))
        assertEquals("收尾写好的概述", cache.snapshots.value.localDays(now, taipei).getValue(today).overview)
    }

    @Test fun localOverviewUsesOnlyFourDistinctShortPolishedSentences() {
        val descriptions = listOf(
            "Confirmed the exhibit date. A second sentence to leave in the activity.",
            "Confirmed the exhibit date.",
            "The artists chose a venue that was close to transit and had rooms for several simultaneous workshops, " +
                "alongside space for the full exhibition and its support team.",
            "", "The invites went out.", "The fifth sentence stays in the activity.",
        )
        val items = descriptions.mapIndexed { index, description ->
            item("fixture-$index", "${today}T10:0$index:00+08:00", description, title = "Ordered the posters")
        }.reversed()
        cache.apply(1, 1, JSONArray(listOf(day(today, 1, "+08:00", "Whole day", items))))
        val overview = cache.snapshots.value.localDays(Instant.parse("2026-11-24T15:00:00Z"), tokyo)
            .getValue(today).overview
        assertEquals("Confirmed the exhibit date. The artists chose a venue that was close to transit and had rooms for several " +
            "simultaneous workshops… Ordered the posters. The invites went out.", overview)
        val lines = "甲乙丙丁".map { it + "育苗标签".repeat(11) + "。" }
        val rows = lines.mapIndexed { i, line -> item("bed-$i", "${today}T10:0$i:00+08:00", line) }
        cache.apply(1, 2, JSONArray(listOf(day(today, 2, "+08:00", null, rows))))
        assertEquals(lines.take(3).joinToString(""), cache.snapshots.value
            .localDays(Instant.parse("2026-11-24T15:00:00Z"), tokyo).getValue(today).overview)
        val words = listOf("A", "B", "C").map { "$it " + "go ".repeat(27) + "on." } + "Done."
        val english = words.mapIndexed { i, line -> item("row-$i", "${today}T10:0$i:00+08:00", line) }
        cache.apply(1, 3, JSONArray(listOf(day(today, 3, "+08:00", null, english))))
        assertEquals(words.take(2).joinToString(" "), cache.snapshots.value
            .localDays(Instant.parse("2026-11-24T15:00:00Z"), tokyo).getValue(today).overview)
    }

    @Test fun bindingChecksAllCachedRecordIdsInOneBatch() {
        val ids = (1..2_000).map { "recording-$it" }.toSet()
        val other = item("other", "${today}T10:00:00+08:00", "another fixture")
            .put("record_ids", JSONArray(listOf("unrelated")))
        val recording = item("audio", "${today}T10:01:00+08:00", "fictional recording")
            .put("record_ids", JSONArray(ids))
        cache.apply(1, 2, JSONArray(listOf(day(today, 2, "+08:00", "example", listOf(other, recording), listOf(recording)))))

        var queries = 0
        val requested = mutableSetOf<String>()
        val restored = TimelineCache(disk, deletedRecords = { batch ->
            queries++
            requested += batch
            batch intersect setOf("recording-731")
        }, zone = { taipei }) { today }.apply { bind("test-hub:test-phone") }

        val restoredDay = restored.snapshots.value.days.getValue(today)
        assertEquals(ids + "unrelated", requested)
        assertEquals(listOf("other"), restoredDay.items.map { it.id })
        assertTrue(restoredDay.drafts.isEmpty())
        assertNull(restoredDay.overview)
        assertEquals(ProjectionCursor(1, 2), restored.cursor)
        println("Cached record IDs: ${requested.size}, deletion queries: $queries")
        assertEquals(1, queries)
    }

    @Test fun ordinaryDeleteWithdrawsCachedTitlesBeforeAckAndReplaysAPageWaitingForCutIds() {
        val original = day(today, 1)
        val items = original.getJSONObject("data").getJSONObject("detail").getJSONArray("items")
        items.put(item("kept", "2026-11-24T15:00:00+08:00", "保留活动"))
        cache.apply(1, 1, JSONArray(listOf(original)))
        assertTrue(disk.state.toString().contains("梳理虚构展览"))

        val page = JSONObject().put("cursor", 2).put("more", false).put("changes", JSONArray(listOf(
            change(1, "delete", "future").put("source", "android.audio").put("source_ref", "cut-new"),
            change(2, "delete", "fixture-record").put("source", "android.audio").put("source_ref", "plain"),
        )))
        val saved = mutableSetOf<String>()
        var acks = 0
        fun round(prepared: Boolean, failWithdrawal: Boolean = false) = pullRecordingChanges({ op, body ->
            when (op) {
                "sync" -> page
                "sync.ack" -> {
                    assertEquals(2L, body.getLong("cursor"))
                    assertEquals(setOf("fixture-record", "future"), saved)
                    assertEquals(listOf("kept"), cache.snapshots.value.days.getValue(today).items.map { it.id })
                    assertFalse(disk.state.toString().contains("梳理虚构展览"))
                    acks++
                    JSONObject().put("ok", true)
                }
                else -> error(op)
            }
        }, defer = { prepared && it.ref == "cut-new" }, withdraw = {
            if (failWithdrawal) error("fixture: cache write failed")
            cache.withdrawRecords(it)
        }) { changes -> saved += changes.map { (it as RecordChange.Delete).id } }

        assertThrows(IllegalStateException::class.java) { round(prepared = true, failWithdrawal = true) }
        assertTrue(saved.isEmpty())
        assertEquals(0, acks)
        round(prepared = true)
        assertEquals(setOf("fixture-record"), saved)
        assertEquals(0, acks)
        assertNull(cache.snapshots.value.days.getValue(today).overview)
        val restored = TimelineCache(disk, zone = { taipei }) { today }.apply { bind("test-hub:test-phone") }
        assertEquals(listOf("kept"), restored.snapshots.value.days.getValue(today).items.map { it.id })
        assertThrows(IllegalStateException::class.java) { round(prepared = false, failWithdrawal = true) }
        assertEquals(0, acks)
        round(prepared = false)
        assertEquals(1, acks)
    }

    // 回归（2026-11-24 审查第 2 条）
    @Test fun withdrawingLocalDeleteKeepsOtherSegmentsAndCannotBeUndoneByAnOldReply() {
        val unrelated = today.minusDays(1)
        val original = day(today, 1)
        val data = original.getJSONObject("data")
        val items = data.getJSONObject("detail").getJSONArray("items")
        items.put(JSONObject(items.getJSONObject(0).toString()).put("id", "unaffected")
            .put("record_ids", JSONArray(listOf("other-record"))))
        data.put("drafts", JSONArray(listOf(JSONObject(items.getJSONObject(0).toString()).put("id", "draft"))))
        val otherDay = day(unrelated, 2)
        otherDay.getJSONObject("data").getJSONObject("detail").getJSONArray("items").getJSONObject(0)
            .put("record_ids", JSONArray(listOf("other-day-record")))
        val gone = mutableSetOf<String>()
        val localCache = TimelineCache(disk, deletedRecords = { it intersect gone }) { today }.apply {
            bind("test-hub:test-phone")
            apply(1, 2, JSONArray(listOf(original, otherDay)))
        }
        gone += "fixture-record"
        localCache.withdrawRecords(gone)
        val affected = localCache.snapshots.value.days.getValue(today)
        assertEquals(listOf("unaffected"), affected.items.map { it.id })
        assertTrue(affected.drafts.isEmpty())
        assertNull(affected.overview)
        assertEquals("安排展览", localCache.snapshots.value.days[unrelated]?.overview)
        assertEquals(ProjectionCursor(1, 2), localCache.cursor)
        assertEquals(1, localCache.snapshots.value.invalidation)
        val restarted = TimelineCache(disk, deletedRecords = { it intersect gone }) { today }.apply {
            bind("test-hub:test-phone")
            apply(1, 3, JSONArray(listOf(original.put("seq", 3))))
        }
        assertEquals(affected, restarted.snapshots.value.days[today])
    }

    // 回归（2026-11-24 审查第 4 条）
    @Test fun cachedOffsetIsConvertedToPhoneTimeAndNullDescriptionsAreEmpty() {
        val change = day(today, 1)
        change.getJSONObject("data").getJSONObject("detail").getJSONArray("items").getJSONObject(0)
            .put("t_start", "2026-11-23T20:43:41+08:00")
            .put("description", JSONObject.NULL).put("excerpt", JSONObject.NULL)
        cache.apply(1, 1, JSONArray(listOf(change)))
        val item = cache.snapshots.value.days.getValue(today).items.single()
        assertEquals(Instant.parse("2026-11-23T12:43:41Z"), item.start)
        assertEquals("07:43", item.start.atZone(ZoneId.of("America/New_York")).toLocalTime().toString().take(5))
        assertEquals("", item.description)
    }

    @Test fun projectedItemsExposeDevicesAndOldItemsStayVisibleWhenFiltering() {
        val change = day(today, 1)
        val item = change.getJSONObject("data").getJSONObject("detail").getJSONArray("items").getJSONObject(0)
        item.put("devices", JSONArray(listOf("mac-test", "android-test")))
        cache.apply(1, 1, JSONArray(listOf(change)))
        val projected = cache.snapshots.value.days.getValue(today).items.single()
        assertEquals(setOf("mac-test", "android-test"), projected.devices)
        assertTrue(projected.matchesDevice("android"))
        assertFalse(projected.matchesDevice("win"))
        assertTrue(TimelineItem("legacy", Instant.EPOCH, "", "", emptyList(), emptySet(), emptySet()).matchesDevice("win"))
    }

    // 回归（2026-11-24 审查第 7 条）
    @Test fun pullAndAckConflictsRetryFromCommittedCursorWithoutWipingOtherDays() = runBlocking {
        cache.apply(1, 1, JSONArray(listOf(day(today, 1))))
        val requested = mutableListOf<Pair<String, Long>>()
        sync.pull("view") { op, body ->
            requested += op to body.getLong("cursor")
            assertTrue(today in cache.snapshots.value.days)
            when (requested.size) {
                1, 3 -> throw DeviceStatus(409, op)
                2, 4 -> JSONObject().put("epoch", 1).put("reset", false).put("more", false)
                    .put("cursor", 2).put("changes", JSONArray())
                else -> JSONObject().put("ok", true)
            }
        }
        assertEquals(listOf("projection.pull" to 1L, "projection.pull" to 1L, "projection.ack" to 2L,
            "projection.pull" to 2L, "projection.ack" to 2L), requested)
        var calls = 0
        try {
            sync.pull("view") { op, _ -> calls++; throw DeviceStatus(409, op) }
            fail("Expected a bounded conflict retry")
        } catch (error: DeviceStatus) {
            assertEquals(409, error.status)
        }
        assertEquals(4, calls)
        assertTrue(today in cache.snapshots.value.days)
    }

    @Test fun resumingCanFindMacOnTheSameWifiBeforeDiscoveryBackoffExpires() = runBlocking {
        val backoff = DirectDiscoveryBackoff { 10L }
        try {
            backoff.find("same-wifi", canRelay = true) { throw MacUnavailable(false) }
            fail("Expected the Mac to be offline")
        } catch (_: MacUnavailable) { }
        assertEquals("http://test-mac", backoff.find("same-wifi", canRelay = true, forceProbe = true) { "http://test-mac" })
    }

    private fun day(date: LocalDate, seq: Long): JSONObject {
        val item = JSONObject().put("id", "fixture-item").put("title", "梳理虚构展览")
            .put("description", "确认合成示例的顺序").put("t_start", "${date}T14:30:00+08:00")
            .put("sources", JSONArray(listOf("mac.wechat"))).put("devices", JSONArray(listOf("mac-test")))
            .put("record_ids", JSONArray(listOf("fixture-record")))
        val data = JSONObject().put("detail", JSONObject().put("summary", "安排展览").put("items", JSONArray(listOf(item))))
        return change(seq, "day", date.toString()).put("op", "upsert").put("data", data)
    }

    private fun change(seq: Long, kind: String, id: String) =
        JSONObject().put("kind", kind).put("id", id).put("seq", seq).put("op", "delete")

    private fun day(date: LocalDate, seq: Long, offset: String?, overview: String?, items: List<JSONObject>, drafts: List<JSONObject> = emptyList()): JSONObject {
        val data = JSONObject().put("detail", JSONObject().put("summary", overview).put("items", JSONArray(items)))
            .put("drafts", JSONArray(drafts))
        if (offset != null) data.put("day_start", "${date}T00:00:00$offset")
            .put("day_end", "${date.plusDays(1)}T00:00:00$offset")
        return change(seq, "day", date.toString()).put("op", "upsert").put("data", data)
    }

    private fun item(id: String, start: String, description: String, device: String = "mac-test", title: String = id) =
        JSONObject().put("id", id).put("t_start", start).put("title", title).put("description", description)
            .put("devices", JSONArray(listOf(device))).put("record_ids", JSONArray(listOf("$id-record")))

    private class MemoryDisk : TimelineDisk {
        var state: JSONObject? = null
        private var currentOwner: String? = null
        override fun read(owner: String): JSONObject? = state?.takeIf { currentOwner == owner }
        override fun write(owner: String, state: JSONObject) {
            currentOwner = owner
            this.state = JSONObject(state.toString())
        }
        override fun clear() { state = null }
        override fun storedBytes() = state?.toString()?.toByteArray()?.size?.toLong() ?: 0L
        override fun discard() = ReclaimedSpace(storedBytes()).also { clear() }
    }
}
