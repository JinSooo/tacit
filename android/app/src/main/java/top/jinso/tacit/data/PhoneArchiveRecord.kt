package top.jinso.tacit.data

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import top.jinso.tacit.core.optionalString
import top.jinso.tacit.sources.Sources
import java.time.OffsetDateTime

internal enum class PhoneArchiveState(val wire: String) {
    NORMAL("normal"),
    SUMMARY_EXCLUDED("summary_excluded"),
    CORRECTION_CONFLICT("correction_conflict"),
}

internal data class PhoneArchiveRecord(val record: JSONObject, val state: PhoneArchiveState)

internal fun parseCloudArchiveRecord(line: String, includePrivate: Boolean): PhoneArchiveRecord {
    try {
        val row = JSONObject(line)
        val raw = row.optJSONObject("record") ?: throw InvalidPhoneArchive()
        val state = PhoneArchiveState.entries.singleOrNull { it.wire == row.opt("state") } ?: throw InvalidPhoneArchive()
        if (row.length() != 2) throw InvalidPhoneArchive()
        val record = parseArchiveRecord(raw.toString(), includePrivate) ?: throw InvalidPhoneArchive()
        val source = record.getString("source")
        if (state == PhoneArchiveState.SUMMARY_EXCLUDED && source != Sources.AUDIO ||
            state == PhoneArchiveState.CORRECTION_CONFLICT && source != Sources.CORRECTION
        ) throw InvalidPhoneArchive()
        return PhoneArchiveRecord(record, state)
    } catch (_: JSONException) {
        throw InvalidPhoneArchive()
    }
}

private val recordId = Regex("[0-9A-HJKMNP-TV-Z]{26}")
private val recordSource = Regex("[a-z0-9_]+(\\.[a-z0-9_]+)+")
private val recordDevice = Regex("[a-z0-9][a-z0-9-]{0,62}")
private val methods = setOf("ax", "ocr", "asr", "db", "file", "hook", "api", "manual")
private val recordKeys = setOf("id", "schema", "device", "source", "source_ref", "kind", "t_start", "t_end",
    "context", "people", "title", "body", "capture", "sensitivity", "redactions", "corrects", "t_received")
private val contextKeys = setOf("app", "window", "url", "repo", "cwd", "chat", "place")
private val sensitivities = setOf("normal", "private", "redacted")

internal fun parseArchiveRecord(line: String, includePrivate: Boolean): JSONObject? =
    try {
        JSONObject(line).takeIf { validArchiveRecord(it, includePrivate) }?.also(::redactArchiveRecord)
    } catch (_: JSONException) {
        null
    } catch (_: ClassCastException) {
        null
    } catch (_: java.time.DateTimeException) {
        null
    } catch (_: ArithmeticException) {
        null
    }

private fun validArchiveRecord(r: JSONObject, includePrivate: Boolean): Boolean {
    if (r.keys().asSequence().any { it !in recordKeys } || r.opt("schema") != 1 ||
        !validArchiveInstant(r.opt("t_received")) || !recordId.matches(r.string("id")) ||
        !recordDevice.matches(r.string("device")) || !recordSource.matches(r.string("source"))
    ) return false
    val sensitivity = r.string("sensitivity")
    if (sensitivity !in sensitivities || !includePrivate && sensitivity == "private") return false
    val title = r.string("title")
    val body = r.string("body")
    if (title.isBlank() || title.codePointCount(0, title.length) > 200 || body.codePointCount(0, body.length) > 200_000) return false
    val reference = r.optionalString("source_ref")
    if (reference != null && (reference.isEmpty() || reference.codePointCount(0, reference.length) > 512)) return false
    val parent = r.optionalString("corrects")
    if ((r.string("source") == Sources.CORRECTION) != (parent != null) ||
        parent != null && (!recordId.matches(parent) || parent == r.string("id"))) return false
    val start = OffsetDateTime.parse(r.string("t_start")).toInstant().toEpochMilli()
    val end = r.optionalString("t_end")?.let { OffsetDateTime.parse(it).toInstant().toEpochMilli() }
    val kind = r.string("kind")
    if (kind !in setOf("event", "span") || kind == "span" && end == null || end != null && end < start) return false
    val capture = r.getJSONObject("capture")
    if (capture.string("method") !in methods || capture.keys().asSequence().any { it != "method" && it != "confidence" }) return false
    if (capture.has("confidence") && (capture.opt("confidence") as? Number)?.toDouble()?.let { it in 0.0..1.0 } != true) return false
    if (r.has("redactions") && (r.opt("redactions") as? Int)?.let { it >= 0 } != true) return false
    if (r.has("people")) {
        val people = r.getJSONArray("people")
        if ((0 until people.length()).any { people.get(it) !is String }) return false
    }
    if (r.has("context")) {
        val context = r.getJSONObject("context")
        for (key in context.keys()) {
            if (key == "extra") context.getJSONObject(key)
            else if (key !in contextKeys || !context.isNull(key) && context.opt(key) !is String) return false
        }
    }
    return true
}

/** Restore only records the phone can own and send through its existing upload path. */
internal fun admitPhoneArchiveRecord(
    record: JSONObject, exists: (String) -> Boolean, deleted: (String) -> Boolean,
    insert: (JSONObject) -> Boolean,
): Boolean {
    val id = record.getString("id")
    val parent = record.optionalString("corrects")
    return record.getString("device").startsWith("android-") && record.getString("source") in Sources.UPLOADABLE &&
        !exists(id) && !deleted(id) && (parent == null || exists(parent) && !deleted(parent)) && insert(record)
}

private fun JSONObject.string(key: String): String = get(key) as String

/** Preserve IDs and structured capture metadata while applying the same credential filter as local capture. */
internal fun redactArchiveRecord(record: JSONObject) {
    var count = 0
    fun redact(text: String): String = Secrets.redact(text).let {
        count += it.count
        it.text
    }
    for (key in listOf("title", "body", "source_ref")) {
        record.optionalString(key)?.let { record.put(key, redact(it)) }
    }
    // Iterative traversal also handles nested source-specific objects without using the call stack.
    val pending = ArrayDeque<Any>()
    record.optJSONObject("context")?.let(pending::addLast)
    record.optJSONArray("people")?.let(pending::addLast)
    while (pending.isNotEmpty()) {
        when (val item = pending.removeLast()) {
            is JSONObject -> for (key in item.keys()) {
                when (val value = item.get(key)) {
                    is String -> item.put(key, redact(value))
                    is JSONObject, is JSONArray -> pending.addLast(value)
                }
            }
            is JSONArray -> for (i in 0 until item.length()) {
                when (val value = item.get(i)) {
                    is String -> item.put(i, redact(value))
                    is JSONObject, is JSONArray -> pending.addLast(value)
                }
            }
        }
    }
    if (count > 0) {
        record.put("redactions", (record.optInt("redactions").toLong() + count).coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
        if (record.getString("sensitivity") != "private") record.put("sensitivity", "redacted")
    }
}
