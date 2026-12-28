package top.jinso.tacit.ui

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.*
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.Ids

class SegmentDeleteEntryTest {
    private val root = Ids.next()
    private val point = Point(root, root, 1)
    private val recording = SegmentRecording(segmentOrigin("00000000-0000-4000-8000-000000000001"), 1_800_000_000_000,
        listOf(SegmentDeleteBlock("00000000-0000-4000-8000-000000000002", 0, 96000, "digest")),
        listOf(SegmentAnchor(0, 0), SegmentAnchor(2_400_000, 38400), SegmentAnchor(3_600_000, 57600), SegmentAnchor(6_000_000, 96000)),
        listOf(RecordedRoot(HistoryRecord(root, "android.audio", "合成", "我：纸\n我：花\n我：月", 0, 6000, null,
            "normal", null, 0), "clip", SegmentSpan(0, 6_000_000), listOf(SegmentSpan(0, 2_400_000),
            SegmentSpan(2_400_000, 3_600_000), SegmentSpan(3_600_000, 6_000_000)))))
    private val selection = SegmentSelection(setOf(root), point, point)

    @Test fun previewRoundsOnlyDisplayedTimesToTenths() {
        val commit = Commit(recording.request(selection), "test", listOf(17_126_970L, 59_989_016L))
        val plan = PhonePreview(commit, CopyTarget("phone", "recorder", "手机"), emptyList(), emptySet(),
            emptyList(), false, emptyList(), true)
        assertEquals("00:17.1 – 01:00.0", plan.interval)
        assertEquals(listOf(17_126_970L, 59_989_016L), plan.commit.cut)
    }

    @Test fun registerHasStableOriginAndNoContentOrPath() {
        val data = recording.registration(recording.roots.single())
        assertEquals(26, data.getString("origin").length)
        assertEquals("1800000000000000", data.getString("start"))
        assertEquals("[2400000,3600000]", data.getJSONArray("lines").getJSONObject(1).getJSONArray("span").toString())
        assertEquals(recording.registration(recording.roots.single()).toString(), data.toString())
        assertFalse(listOf("纸", "clip", "digest", "owner", "00000000-0000").any { it in data.toString() })
        assertThrows(IllegalStateException::class.java) { recording.request(selection.copy(members = setOf(root, Ids.next()))) }
    }

    @Test fun previewCountsLfRowsAndBindsConfirmationToTheExactPreview() {
        val request = recording.request(selection)
        val target = JSONObject().put("root", root).put("owner", "phone").put("revision", root)
            .put("generation", 0).put("manifest", recording.manifest).put("audio", "mapped")
            .put("removed", JSONArray().put(recording.registration(recording.roots.single()).getJSONArray("lines").getJSONObject(1)))
        val reply = JSONObject().put("op", request.op).put("state", "preview").put("targets", JSONArray().put(target))
            .put("devices", JSONObject().put("phone", "随身手机").put("desk", "  "))
            .put("copies", JSONArray().put(JSONObject().put("target", "desk").put("role", "unverified")))
            .put("cut", JSONArray("[2400000,3600000]")).put("planMac", "a".repeat(64)).put("ready", true).put("deleted_count", 9)
        val plan = recording.preview("phone", request, reply)
        assertTrue(plan.canConfirm)
        assertEquals("花", plan.hits.single().text)
        assertEquals("unverified", plan.copies.single().role)
        assertEquals("随身手机", plan.recorder.name)
        // Resolve a missing device name in the current UI language, never from its wire ID.
        assertEquals("", plan.copies.single().name)
        reply.getJSONObject("devices").put("desk", "另一台设备")
        assertEquals("另一台设备", recording.preview("phone", request, reply).copies.single().name)
        reply.remove("devices")
        assertEquals("", recording.preview("phone", request, reply).recorder.name)
        val body = plan.commit.json()
        assertEquals(setOf("v", "request", "planMac", "cut"), body.keys().asSequence().toSet())
        assertEquals(request.json().toString(), body.getJSONObject("request").toString())
        assertThrows(IllegalStateException::class.java) { recording.preview("other", request, reply) }
        target.put("removed", JSONArray())
        assertThrows(IllegalStateException::class.java) { recording.preview("phone", request, reply) }
    }

    @Test fun receiptKeepsUnverifiedCopiesSeparateFromCleanedCopiesWithTheSameName() {
        val device = CopyTarget("phone", "recorder", "Studio")
        val viewer = CopyTarget("tablet", "viewer", "Studio")
        val unverified = CopyTarget("other", "unverified", "Studio")
        val request = recording.request(selection)
        val line = Utterance(point, "我", "花", recording.roots.single().lines[1])
        val plan = PhonePreview(Commit(request, "test", listOf(2_400_000L, 3_600_000L)), device,
            listOf(line), setOf(point), listOf(viewer, unverified), false, emptyList(), true)
        val host = SegmentDeleteHost(emptyList(), true, true, true, { _, _ -> null }) {}
        host.show(plan)
        host.status(request.op, "committed", delivery = listOf(Delivery(device, "cleaned"),
            Delivery(viewer, "blocked", "key_unavailable"), Delivery(unverified, "cleaned")))
        assertNull(host.plan)
        assertEquals(listOf(R.string.segment_delete_cleaned, R.string.segment_delete_failed,
            R.string.segment_delete_review), host.receipt.map { it.label })
        host.status(request.op, "committed", delivery = listOf(Delivery(viewer, "cleaned"), Delivery(unverified, "cleaned")))
        assertEquals(listOf(R.string.segment_delete_cleaned, R.string.segment_delete_cleaned,
            R.string.segment_delete_review), host.receipt.map { it.label })
    }
}
