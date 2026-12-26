package top.jinso.tacit.audio

import android.app.ActivityManager
import android.os.Bundle
import android.os.Debug
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.LockSupport
import kotlin.math.PI
import kotlin.math.sin

class PhoneRelistenMeasurementTest {
    @Test fun measuresSecondRecognizerWhileCaptureCopiesBlocks() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val memory = context.getSystemService(ActivityManager::class.java)
        val models = requireNotNull(SpeechModels(context).current()) { "Install the approved CPU models first" }
        val htp = QnnCatalog.supported()
        val pcm = FloatArray(2 * SAMPLE_RATE) { i ->
            val time = i.toDouble() / SAMPLE_RATE
            (0.15 * sin(2 * PI * 185 * time) * sin(2 * PI * 3 * time)).toFloat()
        }
        val first = if (htp) {
            val qnn = requireNotNull(QnnModels(context).current()) { "Install the approved QNN model first" }
            QnnClient(context, qnn).also { client ->
                try { client.validate(); client.transcribe(pcm) } catch (error: Exception) {
                    client.close()
                    throw error
                }
            }
        } else {
            LocalSpeechEngine(context, models).also { engine ->
                try { engine.transcribe(pcm) } catch (error: Exception) {
                    engine.close()
                    throw error
                }
            }
        }
        try {
            first.use {
                measure(memory, models, pcm, htp) { json ->
                    Log.i("TacitRelistenTest", "RELISTEN_MEASUREMENT $json")
                    instrumentation.sendStatus(1, Bundle().apply { putString("tacit_relisten_metrics", json.toString()) })
                }
            }
        } finally { pcm.fill(0f) }
    }

    private fun measure(memory: ActivityManager, models: java.io.File, pcm: FloatArray, htp: Boolean, report: (JSONObject) -> Unit) {
        data class Sample(val pssKb: Long, val availableKb: Long, val lowMemory: Boolean)
        fun sample(): Sample {
            val info = ActivityManager.MemoryInfo().also(memory::getMemoryInfo)
            return Sample(Debug.getPss(), info.availMem / 1024, info.lowMemory)
        }

        val before = sample()
        val done = AtomicBoolean(false)
        val started = CountDownLatch(1)
        var blocks = 0
        var missed = 0
        var maxLate = 0L
        var readBack: Short = 0
        // Read and copy one 1,600-sample block every 100 ms, matching the real microphone loop at 16 kHz.
        val capture = Thread({
            val input = ShortArray(1600) { it.toShort() }
            val read = ShortArray(input.size)
            val ring = ShortArray(3 * input.size)
            var deadline = SystemClock.elapsedRealtimeNanos()
            val interval = TimeUnit.MILLISECONDS.toNanos(100)
            while (!done.get()) {
                var now = SystemClock.elapsedRealtimeNanos()
                while (now < deadline && !done.get()) {
                    LockSupport.parkNanos(deadline - now)
                    now = SystemClock.elapsedRealtimeNanos()
                }
                if (done.get()) break
                input.copyInto(read)
                val offset = blocks % 3 * input.size
                read.copyInto(ring, offset)
                readBack = ring[offset + input.lastIndex]
                val late = SystemClock.elapsedRealtimeNanos() - deadline
                if (late >= interval) missed++
                maxLate = maxOf(maxLate, late)
                blocks++
                started.countDown()
                deadline += interval
            }
        }, "relisten-synthetic-capture")
        capture.start()
        val measurements = mutableListOf<Sample>()
        val count = 12
        val start = SystemClock.elapsedRealtime()
        var loaded = start
        var decodeMillis = 0L
        val oldPriority = Process.getThreadPriority(Process.myTid())
        try {
            assertTrue(started.await(1, TimeUnit.SECONDS))
            Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
            LocalSpeechEngine.openRelistener(InstrumentationRegistry.getInstrumentation().targetContext, models, "zh").use { relistener ->
                loaded = SystemClock.elapsedRealtime()
                measurements += sample()
                repeat(count) {
                    val begin = SystemClock.elapsedRealtime()
                    relistener.decode(pcm)
                    decodeMillis += SystemClock.elapsedRealtime() - begin
                    measurements += sample()
                }
            }
        } finally {
            Process.setThreadPriority(oldPriority)
            done.set(true)
            LockSupport.unpark(capture)
            capture.join(2_000)
        }
        val end = SystemClock.elapsedRealtime()
        val after = sample()
        val all = measurements + before + after
        report(JSONObject().put("first_pass", if (htp) "qnn" else "cpu").put("lines", count)
            .put("pss_before_kb", before.pssKb).put("pss_peak_sampled_kb", all.maxOf { it.pssKb }).put("pss_after_kb", after.pssKb)
            .put("available_before_kb", before.availableKb).put("available_min_sampled_kb", all.minOf { it.availableKb })
            .put("available_after_kb", after.availableKb).put("low_memory", all.any { it.lowMemory })
            .put("load_ms", loaded - start).put("decode_ms", decodeMillis).put("elapsed_ms", end - start)
            .put("capture_blocks", blocks).put("capture_missed", missed)
            .put("capture_max_late_ms", TimeUnit.NANOSECONDS.toMillis(maxLate)))
        assertTrue("The simulated capture loop must run concurrently and copy all sample blocks",
            !capture.isAlive && blocks >= 2 && readBack == 1599.toShort() && missed == 0)
        assertTrue("Android reported low memory during the two-session measurement", all.none { it.lowMemory })
    }
}
