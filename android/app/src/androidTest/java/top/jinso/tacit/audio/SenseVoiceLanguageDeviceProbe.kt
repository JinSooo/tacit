package top.jinso.tacit.audio

import android.os.Debug
import android.os.SystemClock
import android.util.Log
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizerResult
import java.io.File

/**
 * Native test skeleton. Call from a dedicated device test with prerecorded synthetic Mandarin and Japanese
 * Float32 PCM at 16 kHz and a verified CPU or QNN config. The caller owns fixture and model staging.
 * Run serially in the process that owns the recognizer, with CPU and QNN tested in separate runs.
 */
internal object SenseVoiceLanguageDeviceProbe {
    private const val TAG = "TacitSenseVoiceProbe"

    fun run(config: OfflineRecognizerConfig, syntheticZh: FloatArray, syntheticJa: FloatArray) {
        require(config.modelConfig.senseVoice.language == "auto")
        require(syntheticZh.isNotEmpty() && syntheticJa.isNotEmpty())
        val forced = config.copy(modelConfig = config.modelConfig.copy(
            senseVoice = config.modelConfig.senseVoice.copy(language = "zh"),
        ))

        report("before_load")
        val asr = timed("load") { OfflineRecognizer(config = config) }
        try {
            val autoZh = timed("auto_zh") { decode(asr, syntheticZh) }
            val autoJa = timed("auto_ja") { decode(asr, syntheticJa) }
            val streamJa = timed("stream_option_zh_on_ja") { decode(asr, syntheticJa, "zh") }
            val forcedJa: OfflineRecognizerResult
            val forcedZh: OfflineRecognizerResult
            try {
                timed("set_config_zh") { asr.setConfig(forced) }
                forcedJa = timed("config_zh_on_ja") { decode(asr, syntheticJa) }
                forcedZh = timed("config_zh_on_zh") { decode(asr, syntheticZh) }
            } finally {
                timed("set_config_auto") { asr.setConfig(config) }
            }
            val restoredZh = timed("restored_auto_zh") { decode(asr, syntheticZh) }
            val restoredJa = timed("restored_auto_ja") { decode(asr, syntheticJa) }

            Log.i(TAG, "provider=${config.modelConfig.provider} " +
                "streamJaUnchanged=${sameResult(autoJa, streamJa)} " +
                "forcedJaChanged=${!sameResult(autoJa, forcedJa)} forcedZhChanged=${!sameResult(autoZh, forcedZh)} " +
                "restoredJaUnchanged=${sameResult(autoJa, restoredJa)} restoredZhUnchanged=${sameResult(autoZh, restoredZh)}")
            // The model emits lang as an output token. Compare text/alignment and a separate cold,
            // explicitly configured zh control before deciding whether the requested prompt took effect.
        } finally {
            asr.release()
            report("released")
        }
    }

    private fun decode(asr: OfflineRecognizer, pcm: FloatArray, streamLanguage: String? = null): OfflineRecognizerResult {
        val stream = asr.createStream()
        return try {
            streamLanguage?.let { stream.setOption("language", it) }
            stream.acceptWaveform(pcm, SAMPLE_RATE)
            asr.decode(stream)
            asr.getResult(stream)
        } finally {
            stream.release()
        }
    }

    private fun sameResult(a: OfflineRecognizerResult, b: OfflineRecognizerResult): Boolean =
        a.lang == b.lang && a.text == b.text && a.timestamps.contentEquals(b.timestamps)

    private inline fun <T> timed(phase: String, operation: () -> T): T {
        val start = SystemClock.elapsedRealtimeNanos()
        val result = operation()
        val elapsedMs = (SystemClock.elapsedRealtimeNanos() - start) / 1_000_000.0
        report(phase, elapsedMs)
        if (result is OfflineRecognizerResult) {
            Log.i(TAG, "phase=$phase lang=${result.lang} text=${result.text}")
        }
        return result
    }

    private fun report(phase: String, elapsedMs: Double? = null) {
        val memory = Debug.MemoryInfo().also { Debug.getMemoryInfo(it) }
        // RSS high-water mark is process lifetime. Sample simultaneous PSS for both app and :qnn separately.
        val rss = File("/proc/self/status").useLines { lines ->
            lines.filter { it.startsWith("VmRSS:") || it.startsWith("VmHWM:") }.joinToString(" ")
        }
        Log.i(TAG, "phase=$phase elapsedMs=$elapsedMs pid=${android.os.Process.myPid()} " +
            "pssKiB=${memory.totalPss} nativeHeapBytes=${Debug.getNativeHeapAllocatedSize()} $rss")
    }
}
