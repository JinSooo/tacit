package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import top.jinso.tacit.core.editableTranscriptLine

// Enable only after measuring low-memory and hardware-accelerated phones.
internal const val PHONE_RELISTEN_ENABLED = true
// Leave 512 MiB of system headroom for the second SenseVoice session and other processes.
internal const val RELISTEN_MIN_AVAILABLE_BYTES = 512L * 1024 * 1024
internal fun relistenMemoryAvailable(lowMemory: Boolean, bytes: Long) =
    !lowMemory && bytes >= RELISTEN_MIN_AVAILABLE_BYTES

internal data class SpeechRecognition(val text: String, val language: String? = null)
internal data class RelistenCandidate(val root: String, val lineIndex: Int, val segment: ConversationLanguage.Segment)
internal data class RelistenScene(val roots: Set<String>, val rows: List<JSONObject>, val closedAt: Long)
internal interface RelistenDecoder : AutoCloseable {
    fun decode(samples: FloatArray): SpeechRecognition
}

private val languageTag = Regex("^<\\|([a-z]+)\\|>$")
private val senseVoiceMarkup = Regex("<\\|[^|]*\\|>")
private val supportedLanguages = setOf("zh", "yue", "en", "ja", "ko")

internal fun senseVoiceRecognition(raw: String, tag: String?): SpeechRecognition {
    fun language(value: String) = (languageTag.matchEntire(value)?.groupValues?.get(1) ?: value)
        .takeIf { it in supportedLanguages }
    return SpeechRecognition(senseVoiceMarkup.replace(raw, "").trim(),
        tag?.let(::language) ?: senseVoiceMarkup.findAll(raw).firstNotNullOfOrNull { language(it.value) })
}

private val relistenWords = Regex("[\\p{L}\\p{N}]+")
private val chineseFiller = "嗯啊哦噢喔呃额唉哎诶欸哈呀哼"
private val englishFiller = Regex("uh+|um+|hmm+|mm+|er+|ah+", RegexOption.IGNORE_CASE)
private val hanLetter = Regex("[\\p{IsHan}&&\\p{L}]")
private val invalidWireBreak = Regex("[\\r\\n\\u0085\\u2028\\u2029\\u0000]")

// Match CollectorCore/AudioRelisten.swift and the shared relisten_outcome fixtures.
internal fun relistenReplacement(result: SpeechRecognition, main: String): String? {
    val text = invalidWireBreak.replace(result.text, " ").trim()
    val words = relistenWords.findAll(text).map { it.value }.toList()
    if (words.isEmpty() || words.all { it.all { char -> char in chineseFiller } || englishFiller.matches(it) }) return null
    val chinese = main == "zh" || main == "yue"
    val matches = result.language == main ||
        chinese && (result.language == "zh" || result.language == "yue" || hanLetter.containsMatchIn(text))
    return if (matches) Secrets.redact(text).text else null
}

/** Null defers the scene. Memory pressure skips it, keeping the first pass for every line. */
internal fun runRelisten(
    enabled: Boolean, lines: List<RelistenCandidate>, memory: () -> Boolean, busy: () -> Boolean,
    read: (RelistenCandidate) -> FloatArray?, open: (String) -> RelistenDecoder,
): Map<String, Map<Int, String?>>? {
    if (!enabled || busy()) return null
    val plan = ConversationLanguage.plan(lines.map { it.segment })
    val main = plan.mainLanguage ?: return emptyMap()
    val retry = plan.retrySegmentIds.toHashSet()
    if (retry.isEmpty()) return emptyMap()
    var decoder: RelistenDecoder? = null
    val results = mutableMapOf<String, MutableMap<Int, String?>>()
    try {
        for (line in lines) {
            if (line.segment.id !in retry) continue
            if (busy()) return null
            if (!memory()) return emptyMap()
            val pcm = try { read(line) } catch (_: Exception) { null } ?: continue
            try {
                if (busy()) return null
                if (decoder == null && !memory()) return emptyMap()
                val active = decoder ?: try {
                    open(main).also { decoder = it }
                } catch (_: Exception) {
                    return if (busy()) null else emptyMap()
                }
                if (busy()) return null
                if (!memory()) return emptyMap()
                val result = try { active.decode(pcm) } catch (_: Exception) { continue }
                results.getOrPut(line.root, ::mutableMapOf)[line.lineIndex] = relistenReplacement(result, main)
            } finally { pcm.fill(0f) }
        }
        return when {
            busy() -> null
            !memory() -> emptyMap()
            else -> results
        }
    } finally { decoder?.close() }
}

internal data class RelistenBatch(val root: String, val id: String, val lines: Map<Int, String?>) {
    fun storedLines() = JSONArray(lines.entries.sortedBy { it.key }.map { (index, text) ->
        JSONObject().put("line_index", index).apply {
            if (text == null) put("collapsed", true) else put("replacement", text)
        }
    })

    fun upload(body: String): JSONObject {
        val original = body.split('\n')
        val changes = storedLines()
        for (i in 0 until changes.length()) {
            val line = changes.getJSONObject(i)
            line.put("original_text", editableTranscriptLine(original[line.getInt("line_index")]).text)
        }
        return JSONObject().put("record_id", root).put("revision_id", root).put("batch_id", id).put("lines", changes)
    }

    companion object {
        fun readLines(json: String): Map<Int, String?> {
            val rows = JSONArray(json)
            return (0 until rows.length()).associate { i ->
                val line = rows.getJSONObject(i)
                line.getInt("line_index") to if (line.optBoolean("collapsed")) null else line.getString("replacement")
            }
        }
    }
}
