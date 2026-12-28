package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.AudioPurge
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.SegmentCleanupFence
import top.jinso.tacit.audio.SegmentDeleteBlock
import top.jinso.tacit.audio.SegmentDeletePlan
import top.jinso.tacit.audio.SegmentFragment
import top.jinso.tacit.audio.SegmentRoot
import top.jinso.tacit.audio.canonicalJson
import top.jinso.tacit.audio.segmentOrigin
import top.jinso.tacit.audio.voiceprint
import top.jinso.tacit.data.ConversationPointSource
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.SummaryRecordLimits
import java.io.File
import java.time.Instant

/** Block 3 wire groups of schema/fixtures/device-local-{audio,conversation}.json, read from the shared files. */
class DeviceLocalSyncTest {
    private val audio = JSONObject(File("../../schema/fixtures/device-local-audio.json").readText()).getJSONObject("wire")
    private val conversation = JSONObject(File("../../schema/fixtures/device-local-conversation.json").readText())
    private val wire = conversation.getJSONObject("wire")
    private val delivery = conversation.getJSONArray("delivery").let { list -> List(list.length()) { list.getJSONObject(it) } }
        .associateBy { it.getString("id") }
    private val invite = Invitation(audio.getJSONObject("pairSeed").getString("hub_id"), "Fixture hub", "pk", "code",
        emptyList(), Instant.now().plusSeconds(600))
    private val connection = JSONObject().put("hub", "fixture-hub").put("device", "android-aaaaaaaa")

    @Test fun pairingReceiptsCarryAtMostOneSeedAndEveryFormEndsTheChance() {
        val seeded = pairedDevice(invite, audio.getJSONObject("pairSeed"))
        assertEquals(audio.getJSONObject("pairSeed").getString("device_id"), seeded.id)
        val expected = audio.getJSONObject("pairSeed").getJSONObject("initial_voiceprint").voiceprint()
        assertArrayEquals(expected.vector, seeded.initialVoiceprint!!.vector, 0f)
        assertEquals(expected.threshold, seeded.initialVoiceprint!!.threshold, 0.0)
        assertNull(pairedDevice(invite, audio.getJSONObject("pairNull")).initialVoiceprint)
        assertNull(pairedDevice(invite, audio.getJSONObject("pairLegacy")).initialVoiceprint)
        // An unusable seed never fails pairing; it is treated as no seed.
        val broken = JSONObject(audio.getJSONObject("pairSeed").toString())
            .put("initial_voiceprint", JSONObject().put("vector", JSONArray(listOf(0, 0))).put("threshold", 2))
        assertNull(pairedDevice(invite, broken).initialVoiceprint)
    }

    @Test fun pendingSeedKeepsTheReceiptValueOrAnExplicitNoSeed() {
        val seed = pairedDevice(invite, audio.getJSONObject("pairSeed")).initialVoiceprint!!
        val kept = pendingSeed(seed).getJSONObject("voiceprint").voiceprint()
        assertArrayEquals(seed.vector, kept.vector, 0f)
        assertEquals(seed.threshold, kept.threshold, 0.0)
        val none = pendingSeed(null)
        assertTrue(none.has("voiceprint") && none.isNull("voiceprint"))
    }

    @Test fun explicitCleanupRequestAndAckMatchTheSharedWire() {
        assertEquals(canonicalJson(audio.getJSONObject("newSync").getJSONObject("body")), canonicalJson(ExplicitCleanup.request()))
        val fromNew = ExplicitCleanup.parse(audio.getJSONObject("newSync").getJSONObject("reply"))
        assertEquals(fromNew, ExplicitCleanup.parse(audio.getJSONObject("oldSync").getJSONObject("reply")))
        assertEquals(canonicalJson(audio.getJSONObject("ack").getJSONObject("body")), canonicalJson(fromNew.ack()))
        assertTrue(ExplicitCleanup.parse(audio.getJSONObject("noCleanup")).isEmpty)
    }

    @Test fun failedCleanupIsNotAcknowledgedAndTheRetryConfirmsOnlyAppliedWork() = runBlocking {
        val steps = mutableListOf<String>()
        val expected = ExplicitCleanup.parse(audio.getJSONObject("oldSync").getJSONObject("reply"))
        suspend fun round(failSave: Boolean) = syncExplicitCleanup({ op, body ->
            steps += op
            when (op) {
                "audio.sync" -> {
                    assertTrue(body.getBoolean("device_local_audio"))
                    audio.getJSONObject("oldSync").getJSONObject("reply")
                }
                "audio.sync.ack" -> {
                    assertEquals(canonicalJson(audio.getJSONObject("ack").getJSONObject("body")), canonicalJson(body))
                    JSONObject().put("acknowledged", true)
                }
                else -> error(op)
            }
        }, receive = { time, _ -> time?.let { AudioPurge(it, it) } }) { purge, refs ->
            assertEquals(expected.cutoff?.toEpochMilli(), purge?.before)
            assertEquals(expected.deleted.toSet(), refs)
            steps += "save"
            if (failSave) throw java.io.IOException("fixture: disk full")
        }
        assertTrue(runCatching { round(true) }.exceptionOrNull() is java.io.IOException)
        assertEquals(listOf("audio.sync", "save"), steps)
        steps.clear()
        round(false)
        assertEquals(listOf("audio.sync", "save", "audio.sync.ack"), steps)
    }

    @Test fun explicitCleanupAcceptsAnOffsetAndAcknowledgesTheOriginalTimestamp() {
        val timestamp = "2030-06-10T08:00:00+08:00"
        val cleanup = ExplicitCleanup.parse(JSONObject().put("purge_before", timestamp)
            .put("delete_conversations", JSONArray()))
        assertEquals(Instant.parse("2030-06-10T00:00:00Z"), cleanup.cutoff)
        assertEquals(timestamp, cleanup.ack().getString("purged_at"))
    }

    @Test fun aPreparedRunHoldsOnlyItsRefsAndOverlappingTimeAndReleasesThemOnRetry() = runBlocking {
        val scene = "00000000-0000-4000-8000-000000000000"
        val blocks = (1..3).map { n ->
            SegmentDeleteBlock(scene.dropLast(1) + n, (n - 1L) * SAMPLE_RATE, SAMPLE_RATE, "test")
        }
        val root = SegmentRoot("0".repeat(26), blocks[1].id, listOf(SegmentFragment("1".repeat(26), "provisional", listOf(0))))
        val plan = SegmentDeletePlan("hub", "op", segmentOrigin(scene), "manifest", 0, 1,
            SAMPLE_RATE.toLong() until SAMPLE_RATE + 10L, blocks, listOf(root))
        val pending = SegmentCleanupFence(plan, 2_000) { "wire-$it" }
        val physical = "wire-${blocks[0].id}"
        assertFalse(pending.overlaps(0, 1_000))
        assertTrue(pending.overlaps(999, 1_001))
        assertTrue(pending.overlaps(3_999, 4_000))
        assertFalse(pending.overlaps(4_000, 4_001))
        assertTrue(pending.defers("hub", root.id, null) { _, _ -> true })
        assertTrue(pending.defers("hub", "different", physical) { _, _ -> true })
        assertTrue(pending.defers("hub", "new", "cut-new") { _, _ -> false })
        assertFalse(pending.defers("hub", "old", "cut-old") { _, _ -> true })
        assertFalse(pending.defers("other-hub", "other", "cut-other") { _, _ -> false })

        val acks = mutableListOf<JSONObject>()
        val applied = mutableListOf<Pair<Instant?, Set<String>>>()
        suspend fun round(fence: SegmentCleanupFence?, before: String?, vararg refs: String) =
            syncExplicitCleanup({ op, body ->
                when (op) {
                    "audio.sync" -> JSONObject().put("purge_before", before).put("delete_conversations", JSONArray(refs.toList()))
                    "audio.sync.ack" -> {
                        acks += body
                        JSONObject().put("acknowledged", true)
                    }
                    else -> error(op)
                }
            }, fence, erased = { it == "cut-erased" }, receive = { time, _ -> time?.let { AudioPurge(it, it) } }) { purge, ready ->
                applied += purge?.before?.let(Instant::ofEpochMilli) to ready
            }

        val overlap = "1970-01-01T00:00:01.001Z"
        val earlier = "1970-01-01T00:00:01Z"
        round(pending, overlap, physical, scene, "cut-new")
        assertTrue(applied.isEmpty())
        assertTrue(acks.isEmpty())
        round(pending, overlap, physical, scene, "cut-new", "other", "cut-erased")
        assertEquals(null to setOf("other"), applied.single())
        assertFalse(acks.single().has("purged_at"))
        assertEquals(listOf("other", "cut-erased"), acks.single().getJSONArray("deleted").strings())
        round(pending, earlier, physical)
        assertEquals(Instant.parse(earlier) to emptySet<String>(), applied.last())
        assertEquals(earlier, acks.last().getString("purged_at"))
        round(null, overlap, physical, scene)
        assertEquals(Instant.parse(overlap) to setOf(physical, scene), applied.last())
        assertEquals(overlap, acks.last().getString("purged_at"))
        assertEquals(listOf(physical, scene), acks.last().getJSONArray("deleted").strings())
    }

    @Test fun cleanupNeverFallsBackToAnUnversionedRequest() = runBlocking {
        for (error in listOf(DeviceStatus(400, "audio.sync"), DeviceStatus(403, "audio.sync"), DeviceRemoved())) {
            var calls = 0
            val thrown = runCatching {
                syncExplicitCleanup({ _, _ -> calls++; throw error }, receive = { _, _ -> error("No request") }) { _, _ -> fail() }
            }.exceptionOrNull()
            assertSame(error, thrown)
            assertEquals(1, calls)
        }
    }

    @Test fun newPutCarriesEveryRootVersionAndDisabledSendsNothing() {
        val put = wire.getJSONObject("newPut")
        val item = put.getJSONObject("body").getJSONArray("summaries").getJSONObject(0)
        val summary = summaryFrom(item)
        val body = summaryUploadBody(connection.put("summary_max_points", 7), true, listOf(summary))
        assertEquals(canonicalJson(put.getJSONObject("body")), canonicalJson(body))

        val disabled = delivery.getValue("disabled")
        assertEquals("disabledPut", disabled.getJSONObject("expect").getString("wire"))
        assertEquals(canonicalJson(wire.getJSONObject("disabledPut").getJSONObject("body")),
            canonicalJson(summaryUploadBody(connection, false, emptyList())))
    }

    @Test fun legacyLimitTrimsOnlyTheUploadedCopy() {
        val case = delivery.getValue("old-limit")
        val initial = case.getJSONObject("initial")
        assertTrue(initial.isNull("destinationLimit"))
        val points = List(initial.getInt("ownPoints")) { "Point $it" }
        val sources = List(initial.getInt("ownEvidenceLists")) { listOf(ConversationPointSource("00000000000000000000000001", "00000000000000000000000001", it)) }
        val own = ConversationSummary("00000000000000000000000001", listOf("00000000000000000000000001"), 0, 1, "Title", "Summary.",
            points, sources, mapOf("00000000000000000000000001" to "00000000000000000000000001"))
        val sent = summaryUploadBody(JSONObject().put("hub", "legacy").put("device", "android-aaaaaaaa"), true, listOf(own))
            .getJSONArray("summaries").getJSONObject(0)
        val expect = case.getJSONObject("expect")
        assertEquals(expect.getInt("wirePoints"), sent.getJSONArray("points").length())
        assertEquals(expect.getInt("wireEvidenceLists"), sent.getJSONArray("point_sources").length())
        assertEquals(expect.getInt("ownPoints"), own.points.size)
    }

    @Test fun aLongSceneWaitsForAnUpgradedReceiverWithoutBlockingShorterScenes() = runBlocking {
        val sample = conversation.getJSONObject("longConversation")
        val count = sample.getInt("roots")
        val ids = List(count) { it.toString().padStart(26, '0') }
        val long = ConversationSummary(ids.first(), ids, 0, 1, "Paper", "Paper.", emptyList(),
            recordRevisions = ids.associateWith { it })
        val next = long.copy(id = "next", recordIds = listOf("next"), recordRevisions = mapOf("next" to "next"))
        val scenes = listOf(long, next).map { it to it.recordRevisions!! }
        suspend fun select(reply: JSONObject): List<ConversationSummary> {
            var batch = emptyList<ConversationSummary>()
            syncSummaryOperations(connection, JSONObject(), { _, _ -> reply }, false, {}, {}) { limits, _ ->
                batch = limits.batch(scenes) { _, _ -> true }
            }
            return batch
        }
        val old = wire.getJSONObject("legacyPull").getJSONObject("reply")
        val current = wire.getJSONObject("newPull").getJSONObject("reply")
        assertEquals(sample.getInt("legacyRoots"), SummaryRecordLimits(old).perScene)
        assertEquals(sample.getInt("batchRoots"), SummaryRecordLimits(current).perScene)
        assertEquals(listOf(next), select(old))
        val uploaded = select(current)
        assertEquals(listOf(long, next), uploaded)
        val item = summaryUploadBody(connection, true, uploaded).getJSONArray("summaries").getJSONObject(0)
        assertEquals(ids, item.getJSONArray("record_ids").strings())
        assertEquals(count, item.getJSONObject("record_revisions").length())
        assertEquals(listOf(next), select(old))
        assertEquals(listOf(long), select(JSONObject().put("summary_max_records", count)))
        assertEquals(listOf(next), select(JSONObject().put("summary_max_records", "25000")))

        val small = sample.getInt("smallEnvelopeBytes")
        val upload = SummaryUpload(connection, true, small)
        val narrow = SummaryRecordLimits(current).batch(scenes, upload::add) { _, _ -> true }
        assertEquals(listOf(next.id), narrow.map { it.id })
        val wireItems = upload.body.getJSONArray("summaries")
        assertEquals(1, wireItems.length())
        assertEquals(next.id, wireItems.getJSONObject(0).getString("id"))
        assertTrue(upload.body.toString().toByteArray().size <= deviceBodyBudget(small))
        val direct = SummaryUpload(connection, true, MAX_ENVELOPE)
        assertEquals(listOf(long, next), SummaryRecordLimits(current).batch(scenes, direct::add) { _, _ -> true })
    }

    private fun summaryFrom(item: JSONObject): ConversationSummary {
        val ids = item.getJSONArray("record_ids")
        val points = item.getJSONArray("points")
        val sources = item.getJSONArray("point_sources")
        val revisions = item.getJSONObject("record_revisions")
        return ConversationSummary(item.getString("id"), List(ids.length(), ids::getString), 0, 1, item.getString("title"),
            item.getString("summary"), List(points.length(), points::getString),
            List(sources.length()) { index ->
                val list = sources.getJSONArray(index)
                List(list.length()) { val s = list.getJSONObject(it); ConversationPointSource(s.getString("record_id"), s.getString("revision_id"), s.getInt("line_index")) }
            },
            revisions.keys().asSequence().associateWith(revisions::getString))
    }
}
