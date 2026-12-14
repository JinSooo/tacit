package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import android.os.Bundle
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import java.io.File
import java.util.concurrent.CountDownLatch

/**
 * Run this class with verify-device.py to enumerate the probe occurrences without stopping.
 * For an actual cut, use --powercut seed:4:STAGING:abort, then stopAt:4:STAGING:abort,
 * kill the dedicated VM at POWERCUT-READY, cold boot, and run verify:4:STAGING:abort.
 * The expected journal phase and hub decision come from the host, never from the recovered DB.
 */
@RunWith(AndroidJUnit4::class)
class SegmentDeletePowerLossDeviceTest {
    private val runner = InstrumentationRegistry.getInstrumentation()
    private val audio = runner.context.assets.open("fixtures/segment-delete.json").bufferedReader()
        .use { JSONObject(it.readText()).getJSONObject("audio") }
    private val sample = audio.getJSONObject("android")
    private val cut = audio.getJSONArray("cutFrames").let { it.getLong(0) until it.getLong(1) }
    private val lines = listOf("竹篮装好。", "薄荷蜜罐")
    private fun signal(frame: Int) = (1 + frame % 20000).toShort()
    private fun body(index: Int) = (if (index == 0) lines else lines.reversed()).joinToString("\n") { "对方：$it" }

    private val request = InstrumentationRegistry.getArguments().getString("powercut")
    private val name = "segment-powercut-" + (request?.substringAfter(':') ?: Ids.next())
    private val base = runner.targetContext
    private val dir = File(base.noBackupFilesDir, name)
    private val baseline = File(dir, "baseline.json")
    private val keys = mutableSetOf<String>()
    private val context = object : ContextWrapper(base) {
        override fun getNoBackupFilesDir() = dir
        override fun getSharedPreferences(key: String, mode: Int) =
            base.getSharedPreferences("$name-$key".also(keys::add), mode)
    }

    private fun withStorage(run: (Vault, EncryptedAudioStore) -> Unit) {
        val vault = Vault(context, Preferences(context).apply { setEnabled(Sources.AUDIO, true) })
        try { run(vault, EncryptedAudioStore(context)) } finally { vault.close() }
    }

    private fun seed() {
        check(dir.mkdir()) { "Unverified power cut fixture still exists" }
        withStorage { vault, store ->
            val blocks = sample.getJSONArray("blocks").objects().map {
                val span = it.getJSONArray("global")
                val first = span.getInt(0)
                val pcm = ShortArray(span.getInt(1) - first) { n -> signal(first + n) }
                val id = store.add(pcm, 100000L + first * 1000L / SAMPLE_RATE)
                SegmentDeleteBlock(id, first.toLong(), pcm.size, store.segmentFiles().original("$id.pcm.enc").cutDigest())
            }
            val roots = blocks.mapIndexed { i, block ->
                val clip = store.clips().single { it.audioClipId() == block.id }
                val start = clip.getLong("start")
                val end = start + block.count * 1000L / SAMPLE_RATE
                val id = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "合成", body(i), start, end,
                    sourceRef = "audio:${block.id}", method = "asr")))
                clip.put("analyzed", true).put("conversation", "lab")
                val zero = sample.getJSONArray("blocks").getJSONObject(i).getJSONArray("localZero")
                val edges = listOf(0, zero.getInt(i), block.count)
                val saved = JSONArray()
                for ((j, text) in (if (i == 0) lines else lines.reversed()).withIndex()) {
                    val row = JSONObject().put("start", edges[j]).put("length", edges[j + 1] - edges[j])
                        .put("speaker", "lab")
                    saved.put(JSONObject(row.toString()).put("text", text).put("label", 1))
                    clip.getJSONArray("utterances").put(row.put("record", id).put("done", true))
                }
                store.addTranscript(JSONObject().put("recordId", id).put("clipId", block.id).put("conversationId", "lab")
                    .put("start", start).put("end", end).put("utterances", saved))
                store.save(clip)
                SegmentRoot(id, block.id, listOf(SegmentFragment(Ids.next(), Ids.next(), listOf(i))))
            }
            val plan = SegmentDeletePlan("lab", Ids.next(), "phone-1", "manifest-1", 2, 3, cut, blocks, roots)
            val files = store.segmentFiles()
            val hashes = JSONObject()
            for (file in blocks.map { it.name }) hashes.put(file, files.original(file).cutDigest())
            // The clip and transcript rows the cut swaps in one index transaction.
            val rows = SegmentIndexRows(checkNotNull(store.indexDbOrNull())).digest(plan)
            val data = JSONObject().put("plan", plan.encode()).put("hashes", hashes).put("rows", rows)
            baseline.outputStream().use { it.write(data.toString().toByteArray()); it.fd.sync() }
            files.sync(files.dir)
            files.sync(dir)
            files.sync(dir.parentFile!!)
        }
    }

    private fun report(message: String) {
        runner.addResults(Bundle().apply { putString("powercut", message) })
        Log.i("TacitPowerCut", message)
    }

    private fun stopAt(plan: SegmentDeletePlan, point: Int) = withStorage { vault, store ->
        val trace = mutableListOf<String>()
        val engine = SegmentDeleteAudio(store, vault, Any()) { label ->
            val number = trace.size + 1
            if (number == point) {
                Log.i("TacitPowerCut", "POWERCUT-READY $number $label ${plan.opId}")
                CountDownLatch(1).await()
            }
            trace += "$number=$label"
        }
        engine.decide(engine.prepare(plan), SegmentDecision.Commit(17))
        check(point == 0) { "Requested probe not reached" }
        report(trace.joinToString(" "))
    }

    private fun blocked(vault: Vault, store: EncryptedAudioStore, plan: SegmentDeletePlan) {
        for (block in plan.blocks) {
            assertFalse(store.exists(block.id))
            assertThrows(IllegalStateException::class.java) { store.pcm(block.id) }
        }
        for (root in plan.roots) {
            assertThrows(IllegalStateException::class.java) { vault.get(root.id) }
            assertThrows(IllegalStateException::class.java) { vault.uploadableWire(root.id) }
            assertThrows(IllegalStateException::class.java) { vault.get(root.fragments.single().id) }
        }
        assertTrue(vault.list(lines.last()).isEmpty())
    }

    private fun text(vault: Vault, plan: SegmentDeletePlan, switched: Boolean) {
        assertEquals(plan.roots.size.toLong(), vault.count())
        for ((i, root) in plan.roots.withIndex()) {
            val fragment = root.fragments.single()
            assertEquals(switched, vault.isRecordDeleted(root.id))
            assertEquals(if (switched) null else body(i), vault.get(root.id)?.body)
            assertEquals(if (switched) "对方：${lines.first()}" else null, vault.get(fragment.id)?.body)
            if (switched) assertNull(vault.wire(root.id))
        }
    }

    private fun verify(plan: SegmentDeletePlan, hashes: JSONObject, rows: String, phase: SegmentPhase, decision: String) {
        val journal = File(dir, "history.db-journal")
        Log.i("TacitPowerCut", "PREOPEN journal=${journal.exists()} size=${journal.length()} op=${plan.opId}")
        val commit = decision == "commit"
        withStorage { vault, store ->
            val engine = SegmentDeleteAudio(store, vault, Any())
            val progress = checkNotNull(engine.status(plan.opId))
            // Even when a durable phase regresses, check the read barrier before failing the case.
            if (phase != SegmentPhase.CLEANED) {
                assertEquals(progress, engine.pending())
                blocked(vault, store, plan)
                if (progress.seq == 0L) {
                    assertEquals(progress, engine.recover { null })
                    blocked(vault, store, plan)
                }
                report("$request ${plan.opId} observed=${progress.phase} seq=${progress.seq} audio and text blocked")
            }
            assertEquals(phase, progress.phase)
            val durable = phase in setOf(SegmentPhase.COMMITTED, SegmentPhase.BLOCKED,
                SegmentPhase.SWITCHED, SegmentPhase.PURGING, SegmentPhase.CLEANED)
            assertEquals(if (durable) 17L else 0L, progress.seq)
            if (durable) check(commit)
            // Inspect the transaction under the writer lock before recovery can repair anything.
            vault.segmentWrite {
                text(vault, plan, phase in setOf(SegmentPhase.SWITCHED, SegmentPhase.PURGING, SegmentPhase.CLEANED))
            }
            if (decision == "unknown") {
                assertEquals(progress, engine.pending())
                return@withStorage
            }
            engine.recover {
                check(!durable)
                if (commit) SegmentDecision.Commit(17) else SegmentDecision.Abort
            }
            assertNull(engine.pending())
            if (commit) {
                val cleaned = engine.unacknowledged().single()
                assertEquals(plan.opId, cleaned.opId)
                assertEquals(SegmentPhase.CLEANED, cleaned.phase)
                assertEquals(17L, cleaned.seq)
                engine.acknowledge(cleaned)
            } else assertEquals(SegmentPhase.ABORTED, engine.status(plan.opId)?.phase)
        }
        if (decision == "unknown") return
        withStorage { vault, store ->
            val engine = SegmentDeleteAudio(store, vault, Any())
            assertTrue(engine.unacknowledged().isEmpty())
            if (commit) assertEquals(SegmentPhase.ACKED, engine.status(plan.opId)?.phase)
            text(vault, plan, commit)
            val files = store.segmentFiles()
            assertFalse(files.stage.exists())
            assertFalse(files.ready.exists())
            val old = hashes.keys().asSequence().map { hashes.getString(it) }.toSet()
            if (commit) {
                assertTrue(vault.list(lines.last()).isEmpty())
                assertFalse(store.indexText().contains(lines.last()))
                assertFalse(files.dir.walkTopDown().any { it.isFile && it.cutDigest() in old })
            } else {
                for (file in hashes.keys()) assertEquals(hashes.getString(file), files.original(file).cutDigest())
                assertEquals(rows, SegmentIndexRows(checkNotNull(store.indexDbOrNull())).digest(plan))
            }
            val ids = plan.roots.map { if (commit) it.fragments.single().id else it.id }
            assertEquals(ids.sorted(), store.transcripts().map { it.getString("recordId") }.sorted())
            var zero = 0
            var same = 0
            for (block in plan.blocks) {
                val actual = store.pcm(block.id)
                val expected = FloatArray(block.count) { n ->
                    val frame = block.first.toInt() + n
                    if (commit && frame.toLong() in cut) { zero++; 0f } else { same++; signal(frame) / 32768f }
                }
                assertArrayEquals(expected, actual, 0f)
            }
            assertEquals(if (commit) sample.getInt("zeroStored") else 0, zero)
            assertEquals(sample.getInt("sameStored") + sample.getInt("zeroStored"), same + zero)
            report("$request ${plan.opId} zero=$zero same=$same text=${ids.size} final=${engine.status(plan.opId)?.phase}")
        }
    }

    @Test fun powerLoss() {
        val mode = request?.substringBefore(':') ?: "trace"
        if (request != null) require(request.matches(Regex("(seed|stopAt|verify):[1-9][0-9]*:[A-Z]+:(abort|commit|unknown)")))
        if (mode == "seed" || mode == "trace") seed()
        val data = JSONObject(baseline.readText())
        val plan = SegmentDeletePlan.decode(data.getString("plan"))
        when (mode) {
            "seed" -> report("$request ${plan.opId}")
            "stopAt" -> stopAt(plan, checkNotNull(request).split(':')[1].toInt())
            "verify" -> {
                val args = checkNotNull(request).split(':')
                verify(plan, data.getJSONObject("hashes"), data.getString("rows"), SegmentPhase.valueOf(args[2]), args[3])
            }
            "trace" -> stopAt(plan, 0)
        }
        if (mode == "trace" || mode == "verify") {
            check(dir.deleteRecursively())
            keys.forEach(base::deleteSharedPreferences)
        }
    }
}
