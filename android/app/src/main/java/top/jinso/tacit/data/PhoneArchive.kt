package top.jinso.tacit.data

import org.json.JSONException
import org.json.JSONObject
import top.jinso.tacit.core.Secrets
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeFormatterBuilder
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
import javax.crypto.Cipher
import javax.crypto.CipherInputStream
import javax.crypto.CipherOutputStream
import javax.crypto.KeyGenerator
import javax.crypto.spec.IvParameterSpec

private const val RECORDS = "records.jsonl"
private const val MANIFEST = "manifest.json"
private const val README = "README.md"
private const val DAYS = "days/"
private const val MAX_MANIFEST_BYTES = 32 * 1024 * 1024
private const val MAX_RECORD_BYTES = 8 * 1024 * 1024
private val dayPath = Regex("""days/(\d{4}-\d{2}-\d{2})\.md""")
private val archiveDate = Regex("""\d{4}-\d{2}-\d{2}""")
private val archiveHash = Regex("[a-f0-9]{64}")
internal val archiveInstant: DateTimeFormatter = DateTimeFormatterBuilder().appendInstant(3).toFormatter()
private val clockTime = DateTimeFormatter.ofPattern("HH:mm", java.util.Locale.ROOT)
private val instructions = """
    # Tacit export

    Open the Markdown files in `days/` to read each day. `records.jsonl` holds the exported text records and corrections, one per line. `manifest.json` lists the files and their checksums. Keep this unencrypted archive somewhere private.

    # Tacit 导出

    打开 `days/` 下的 Markdown 文件即可按天阅读。`records.jsonl` 每行保存一条导出的文字记录或修正。`manifest.json` 列出各文件和校验值。导出文件没有加密，请放在安全的位置。
""".trimIndent() + "\n"

internal data class ExportConversationSummary(val title: String, val summary: String)
internal data class PhoneExportRow(
    val record: JSONObject, val remote: Boolean, val deleted: Boolean, val privateTree: Boolean,
    val summary: ExportConversationSummary? = null,
    val state: PhoneArchiveState = PhoneArchiveState.NORMAL,
) {
    fun visible(device: String, includePrivate: Boolean): Boolean =
        record.getString("device") == device && !remote && !deleted &&
            (includePrivate || !privateTree && record.getString("sensitivity") != "private")
}
// A private correction from another device is deliberately not exported.
// Preserve its restriction on the original, otherwise a restored phone could
// publish the uncorrected version as a public record. Never mutate the vault.
internal fun PhoneExportRow.forEncryptedBackup(): PhoneExportRow =
    if (!privateTree || record.optString("sensitivity") == "private") this
    else copy(record = JSONObject(record.toString()).put("sensitivity", "private"), summary = null)

internal data class PhoneImportResult(val imported: Int, val skipped: Int)
internal class InvalidPhoneArchive : IOException()
internal class PhoneArchiveChanged : IOException()

internal fun writePhoneArchive(
    open: () -> OutputStream, discard: () -> Unit, device: String, includePrivate: Boolean,
    zone: ZoneId, now: Instant, rows: (byDay: Boolean) -> Sequence<PhoneExportRow>,
    check: () -> Unit = {}, verify: () -> Unit = {}, cloudSnapshot: Boolean = false,
    onArchivedAudio: ((JSONObject) -> Unit)? = null,
) {
    try {
        check()
        ZipOutputStream(open().buffered()).use { zip ->
            val hashes = JSONObject()
            // The cloud index carries the actual backup time. Keep the inner ZIP
            // stable for unchanged records, leaving normal user exports timestamped.
            fun entry(name: String) = ZipEntry(name).apply { if (cloudSnapshot) time = 0L }
            var contentTime = Instant.EPOCH
            val files = ArchiveEntries(zip, hashes, ::entry)
            val visible = { byDay: Boolean ->
                val eligible = rows(byDay).onEach { check() }.filter { it.visible(device, includePrivate) }
                if (cloudSnapshot) eligible.map { it.forEncryptedBackup() } else eligible
            }

            var count = 0
            files.open(RECORDS)
            for (row in visible(false)) {
                val record = row.record
                record.remove("media")
                if (!record.has("t_received")) {
                    // Phone records from before export was added have no separate receipt time.
                    val start = OffsetDateTime.parse(record.getString("t_start")).toInstant()
                    record.put("t_received", archiveInstant.format(start))
                }
                if (cloudSnapshot) {
                    contentTime = maxOf(contentTime, OffsetDateTime.parse(record.getString("t_received")).toInstant())
                }
                redactArchiveRecord(record)
                val line = if (cloudSnapshot) JSONObject().put("record", record).put("state", row.state.wire) else record
                files.write(line.toString() + "\n")
                if (cloudSnapshot && !row.privateTree && record.optString("source") == top.jinso.tacit.sources.Sources.AUDIO) {
                    onArchivedAudio?.invoke(record)
                }
                count++
            }
            files.close()

            zip.putNextEntry(entry(DAYS))
            zip.closeEntry()
            var firstDay: LocalDate? = null
            var day: LocalDate? = null
            for (row in visible(true)) {
                val start = OffsetDateTime.parse(row.record.getString("t_start")).atZoneSameInstant(zone)
                val nextDay = start.toLocalDate()
                if (nextDay != day) {
                    if (day != null) files.close()
                    if (firstDay == null) firstDay = nextDay
                    day = nextDay
                    files.open("days/$day.md")
                    files.write("# $day\n\n")
                } else files.write("\n")
                val end = row.record.optString("t_end").takeUnless { it.isBlank() || it == "null" }
                    ?.let { OffsetDateTime.parse(it).atZoneSameInstant(zone) }
                val minutes = clockTime.format(start) + (end?.let { "–" + clockTime.format(it) } ?: "")
                val title = Secrets.redact(row.summary?.title ?: row.record.getString("title")).text
                val body = Secrets.redact(row.record.getString("body")).text
                files.write("## $minutes · ${title.replace(Regex("[\\r\\n]+"), " ")}\n\n")
                row.summary?.let { files.write(Secrets.redact(it.summary).text + "\n\n") }
                body.lineSequence().forEach { files.write("    $it\n") }
            }
            if (day != null) files.close()
            files.open(README)
            files.write(instructions)
            files.close()

            val range = firstDay?.let { JSONObject().put("from", it.toString()).put("to", day.toString()) }
            val manifest = JSONObject()
                .put("format", "tacit-export").put("version", if (cloudSnapshot) 2 else 1)
                .put("exported_at", archiveInstant.format(if (cloudSnapshot) contentTime else now))
                .put("record_count", count).put("date_range", range ?: JSONObject.NULL)
                .put("include_private", includePrivate).put("sha256", hashes)
            zip.putNextEntry(entry(MANIFEST))
            zip.write((manifest.toString(2) + "\n").toByteArray())
            zip.closeEntry()
        }
        check()
        verify()
    } catch (failure: Throwable) {
        try {
            discard()
        } catch (cleanup: Exception) {
            if (cleanup !== failure) failure.addSuppressed(cleanup)
        }
        throw failure
    }
}

private class ArchiveEntries(private val zip: ZipOutputStream, private val hashes: JSONObject, private val entry: (String) -> ZipEntry) {
    private var name = ""
    private val digest = MessageDigest.getInstance("SHA-256")

    fun open(path: String) {
        name = path
        zip.putNextEntry(entry(path))
    }

    fun write(text: String) {
        val bytes = text.toByteArray()
        digest.update(bytes)
        zip.write(bytes)
    }

    fun close() {
        zip.closeEntry()
        hashes.put(name, digest.hex())
    }
}

/** Verify the selected document completely before inserting. The only staged text is encrypted
 * under an ephemeral key, so the file can be changed or disconnected after verification. */
internal fun readPhoneArchive(
    open: () -> InputStream, cache: File, check: () -> Unit = {},
    publish: (() -> PhoneImportResult) -> PhoneImportResult = { it() },
    insert: (JSONObject) -> Boolean,
): PhoneImportResult = readArchive(open, cache, check, publish, cloud = false) { insert(it.record) }

internal fun readCloudPhoneArchive(
    open: () -> InputStream, cache: File, check: () -> Unit = {},
    publish: (() -> PhoneImportResult) -> PhoneImportResult,
    insert: (PhoneArchiveRecord) -> Boolean,
): PhoneImportResult = readArchive(open, cache, check, publish, cloud = true, insert = insert)

private fun readArchive(
    open: () -> InputStream, cache: File, check: () -> Unit,
    publish: (() -> PhoneImportResult) -> PhoneImportResult, cloud: Boolean,
    insert: (PhoneArchiveRecord) -> Boolean,
): PhoneImportResult {
    val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    // CTR keeps staging streaming. Integrity is checked against the SHA-256 manifest
    // before reading any records back from this app-private temporary file.
    val encrypt = Cipher.getInstance("AES/CTR/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
    val stage = File.createTempFile("tacit-restore-", ".tmp", cache)
    try {
        val details = CipherOutputStream(stage.outputStream().buffered(), encrypt).use { out ->
            ZipInputStream(open().buffered()).use { verifyPhoneArchive(it, out, cloud, check) }
        }
        fun readStage() = CipherInputStream(stage.inputStream().buffered(), Cipher.getInstance("AES/CTR/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key, IvParameterSpec(encrypt.iv))
        }).bufferedReader()
        if (details.version == 2) {
            // A damaged or future state must fail before any record reaches the vault.
            readStage().useLines { lines ->
                lines.forEach {
                    check()
                    parseCloudArchiveRecord(it, details.includePrivate)
                }
            }
        }
        return publish {
            var imported = 0
            var skipped = 0
            readStage().useLines { lines ->
                for (line in lines) {
                    check()
                    val record = if (details.version == 2) parseCloudArchiveRecord(line, details.includePrivate)
                        else parseArchiveRecord(line, details.includePrivate)?.let { PhoneArchiveRecord(it, PhoneArchiveState.NORMAL) }
                    if (record != null && insert(record)) imported++ else skipped++
                }
            }
            PhoneImportResult(imported, skipped)
        }
    } finally {
        stage.delete()
    }
}

private data class ArchiveDetails(val version: Int, val includePrivate: Boolean)

private fun verifyPhoneArchive(
    input: ZipInputStream, stage: OutputStream, cloud: Boolean, check: () -> Unit,
): ArchiveDetails {
    var manifest: JSONObject? = null
    val hashes = mutableMapOf<String, String>()
    var days = false
    var count = 0
    var lineBytes = 0
    val buffer = ByteArray(64 * 1024)
    while (true) {
        check()
        val entry = input.nextEntry ?: break
        val path = entry.name
        if (entry.isDirectory) {
            if (path != DAYS || days || input.read() != -1) throw InvalidPhoneArchive()
            days = true
        } else if (path == MANIFEST) {
            if (manifest != null) throw InvalidPhoneArchive()
            val data = ByteArrayOutputStream()
            input.copyChunks(buffer, check) { size ->
                if (data.size() > MAX_MANIFEST_BYTES - size) throw InvalidPhoneArchive()
                data.write(buffer, 0, size)
            }
            manifest = try {
                JSONObject(data.toString("UTF-8"))
            } catch (_: JSONException) {
                throw InvalidPhoneArchive()
            }
        } else {
            if (path in hashes || path != RECORDS && path != README && !validDate(dayPath.matchEntire(path)?.groupValues?.get(1))) {
                throw InvalidPhoneArchive()
            }
            val digest = MessageDigest.getInstance("SHA-256")
            input.copyChunks(buffer, check) { size ->
                digest.update(buffer, 0, size)
                if (path == RECORDS) {
                    for (i in 0 until size) {
                        if (buffer[i] == 10.toByte()) {
                            count++
                            lineBytes = 0
                        } else if (++lineBytes > MAX_RECORD_BYTES) throw InvalidPhoneArchive()
                    }
                    stage.write(buffer, 0, size)
                }
            }
            hashes[path] = digest.hex()
        }
        input.closeEntry()
    }

    val details = manifest ?: throw InvalidPhoneArchive()
    val expectedHashes = details.optJSONObject("sha256") ?: throw InvalidPhoneArchive()
    val includePrivate = details.opt("include_private") as? Boolean ?: throw InvalidPhoneArchive()
    val version = details.opt("version") as? Int ?: throw InvalidPhoneArchive()
    if (details.opt("format") != "tacit-export" || version != 1 && !(cloud && version == 2) ||
        details.opt("record_count") != count || !validArchiveInstant(details.opt("exported_at")) ||
        RECORDS !in hashes || README !in hashes || lineBytes != 0 ||
        !days && hashes.keys.none { it.startsWith(DAYS) } || expectedHashes.length() != hashes.size ||
        hashes.any { (path, actual) -> expectedHashes.opt(path) != actual || !archiveHash.matches(actual) }
    ) throw InvalidPhoneArchive()
    if (count == 0) {
        if (details.opt("date_range") != JSONObject.NULL) throw InvalidPhoneArchive()
    } else {
        val range = details.optJSONObject("date_range") ?: throw InvalidPhoneArchive()
        val from = range.optString("from")
        val to = range.optString("to")
        if (!validDate(from) || !validDate(to) || from > to) throw InvalidPhoneArchive()
    }
    return ArchiveDetails(version, includePrivate)
}

private inline fun InputStream.copyChunks(buffer: ByteArray, check: () -> Unit, consume: (Int) -> Unit) {
    while (true) {
        check()
        val size = read(buffer)
        if (size < 0) return
        consume(size)
    }
}

private fun validDate(value: String?): Boolean =
    value != null && archiveDate.matches(value) && runCatching { LocalDate.parse(value) }.isSuccess

internal fun validArchiveInstant(value: Any?): Boolean =
    value is String && value.length == 24 && runCatching { archiveInstant.format(Instant.parse(value)) == value }.getOrDefault(false)

private fun MessageDigest.hex(): String = buildString(64) {
    for (byte in digest()) {
        append(Character.forDigit((byte.toInt() ushr 4) and 15, 16))
        append(Character.forDigit(byte.toInt() and 15, 16))
    }
}
