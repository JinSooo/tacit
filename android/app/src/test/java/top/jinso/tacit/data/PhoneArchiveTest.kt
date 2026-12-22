package top.jinso.tacit.data

import kotlinx.coroutines.CancellationException
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneId
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

class PhoneArchiveTest {
    @get:Rule val temp = TemporaryFolder()
    private val fixture = File("../../schema/fixtures/phone-export")
    private val now = Instant.parse("2026-12-11T09:30:00Z")
    private val zone = ZoneId.of("Asia/Taipei")
    private val device = "android-fixture"
    private val root = "01KA0000000000000000000001"
    private val correction = "01KA0000000000000000000002"
    private val privateId = "01KA0000000000000000000003"
    private val deletedId = "01KA0000000000000000000004"
    private val remoteId = "01KA0000000000000000000005"

    private fun fixtureRecords() = fixture.resolve("records.jsonl").readLines().map(::JSONObject)
    private fun record(id: String) = fixtureRecords().first().put("id", id).apply { remove("source_ref") }
    private fun row(record: JSONObject, remote: Boolean = false, deleted: Boolean = false, privateTree: Boolean = false) =
        PhoneExportRow(record, remote, deleted, privateTree,
            if (record.getString("id") == root) ExportConversationSummary("Plan the paper forest", "We picked a spot near the window.") else null)

    private fun export(includePrivate: Boolean = false, check: () -> Unit = {}): File {
        val rows = fixtureRecords().map { row(it) } + listOf(
            row(record(privateId).put("sensitivity", "private"), privateTree = true),
            row(record(deletedId), deleted = true),
            row(record(remoteId), remote = true),
            row(record("01KA0000000000000000000006").put("device", "android-elsewhere")),
        )
        val zip = temp.root.resolve("records.zip")
        writePhoneArchive(
            open = { zip.outputStream() }, discard = { require(zip.delete()) }, device = device,
            includePrivate = includePrivate, zone = zone, now = now, rows = { rows.asSequence() },
            check = check,
        )
        return zip
    }

    private fun entries(zip: File): Map<String, String> = ZipInputStream(zip.inputStream()).use { input ->
        buildMap {
            while (true) {
                val entry = input.nextEntry ?: break
                if (!entry.isDirectory) put(entry.name, input.readBytes().toString(Charsets.UTF_8))
            }
        }
    }

    @Test fun onlyLocalLiveRecordsAreExportedAndPrivateRecordsNeedOptIn() {
        val public = entries(export())
        val expected = fixture.walkTopDown().filter(File::isFile)
            .associate { it.relativeTo(fixture).invariantSeparatorsPath to it.readText() }
        assertEquals(expected.keys, public.keys)
        for (name in expected.keys - setOf("manifest.json", "records.jsonl")) assertEquals(expected.getValue(name), public[name])
        val records = public.getValue("records.jsonl").lineSequence().filter(String::isNotBlank).map(::JSONObject).toList()
        assertEquals(fixtureRecords().map { it.toString() }, records.map { it.toString() })
        val manifest = JSONObject(public.getValue("manifest.json"))
        assertEquals(2, manifest.getInt("record_count"))
        assertFalse(manifest.getBoolean("include_private"))
        assertEquals("tacit-export", manifest.getString("format"))
        assertEquals(1, manifest.getInt("version"))
        assertEquals("2026-12-11", manifest.getJSONObject("date_range").getString("from"))
        val expectedManifest = JSONObject(expected.getValue("manifest.json"))
        for (key in listOf("format", "version", "exported_at", "record_count", "date_range", "include_private")) {
            assertEquals(expectedManifest.get(key).toString(), manifest.get(key).toString())
        }
        val hashes = manifest.getJSONObject("sha256")
        assertEquals(public.keys - "manifest.json", hashes.keys().asSequence().toSet())
        for (name in public.keys - "manifest.json") {
            val bytes = public.getValue(name).toByteArray()
            val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
            assertEquals(digest.joinToString("") { "%02x".format(it) }, hashes.getString(name))
        }
        val all = entries(export(includePrivate = true)).getValue("records.jsonl")
        assertTrue(all.contains(privateId))
        assertFalse(all.contains(deletedId))
        assertFalse(all.contains(remoteId))
        assertFalse(all.contains("android-elsewhere"))
    }

    @Test fun restorePreservesRecordsAndSkipsExistingAndDeletedIds() {
        val zip = export()
        val store = linkedMapOf<String, JSONObject>()
        val deleted = hashSetOf<String>()
        fun restore() = readPhoneArchive(zip::inputStream, temp.root) { record ->
            admitPhoneArchiveRecord(record, store::containsKey, deleted::contains) {
                store[it.getString("id")] = it
                true
            }
        }
        assertEquals(PhoneImportResult(2, 0), restore())
        assertEquals(fixtureRecords().map { it.toString() }, store.values.map { it.toString() })
        assertEquals(PhoneImportResult(0, 2), restore())
        store.clear()
        deleted += root
        assertEquals(PhoneImportResult(0, 2), restore())
        assertTrue(store.isEmpty())
    }

    @Test fun desktopRecordsAreNotAdmittedAsPhoneRecords() {
        val desktop = record(root).put("device", "mac-fixture").put("source", "manual.note")
        assertFalse(admitPhoneArchiveRecord(desktop, { false }, { false }) { error("Desktop record reached the library") })
    }

    @Test fun checksumMismatchDoesNotReadAnyRecordIntoTheLibrary() {
        val original = entries(export())
        val malformed = temp.newFile()
        ZipOutputStream(malformed.outputStream()).use { out ->
            for ((name, content) in original) {
                out.putNextEntry(ZipEntry(name))
                out.write((if (name.startsWith("days/")) "Altered day" else content).toByteArray())
                out.closeEntry()
            }
        }
        assertThrows(InvalidPhoneArchive::class.java) {
            readPhoneArchive(malformed::inputStream, temp.root) { error("Record reached the library") }
        }
        assertEquals(2, temp.root.listFiles()!!.size)
    }

    @Test fun cancelledExportRemovesTheIncompleteFile() {
        var checks = 0
        assertThrows(CancellationException::class.java) {
            export(check = { if (++checks == 3) throw CancellationException() })
        }
        assertFalse(temp.root.resolve("records.zip").exists())
    }

    @Test fun cloudArchiveIsStableAcrossBackupTimesAndKeepsRecordState() {
        fun snapshot(at: Instant): ByteArray {
            val output = java.io.ByteArrayOutputStream()
            writePhoneArchive({ output }, {}, device, true, zone, at,
                { fixtureRecords().mapIndexed { index, record ->
                    row(record).copy(state = if (index == 0) PhoneArchiveState.SUMMARY_EXCLUDED else PhoneArchiveState.CORRECTION_CONFLICT)
                }.asSequence() }, cloudSnapshot = true)
            return output.toByteArray()
        }
        val bytes = snapshot(now)
        assertArrayEquals(bytes, snapshot(now.plusSeconds(86400)))
        val states = mutableListOf<PhoneArchiveState>()
        val result = readCloudPhoneArchive({ bytes.inputStream() }, temp.root, publish = { it() }) {
            states.add(it.state)
        }
        assertEquals(fixtureRecords().size, result.imported)
        assertEquals(listOf(PhoneArchiveState.SUMMARY_EXCLUDED, PhoneArchiveState.CORRECTION_CONFLICT), states)
        assertThrows(InvalidPhoneArchive::class.java) {
            readPhoneArchive({ bytes.inputStream() }, temp.root) { error("Cloud record reached ordinary import") }
        }
    }

    @Test fun cloudReaderStillAcceptsVersionOneWithoutInferringState() {
        val states = mutableListOf<PhoneArchiveState>()
        val result = readCloudPhoneArchive(export()::inputStream, temp.root, publish = { it() }) { states.add(it.state) }
        assertEquals(PhoneImportResult(2, 0), result)
        assertEquals(List(2) { PhoneArchiveState.NORMAL }, states)
    }

    @Test fun cloudReaderRejectsMissingUnknownAndMisplacedStateBeforePublication() {
        val output = java.io.ByteArrayOutputStream()
        writePhoneArchive({ output }, {}, device, true, zone, now,
            { fixtureRecords().map { row(it) }.asSequence() }, cloudSnapshot = true)
        val original = entries(temp.newFile().apply { writeBytes(output.toByteArray()) })
        val lines = original.getValue("records.jsonl").trimEnd().lines()
        for (state in listOf(null, "future_state", "summary_excluded")) {
            val bad = JSONObject(lines.last()).apply {
                if (state == null) remove("state") else put("state", state)
            }
            val records = "${lines.first()}\n$bad\n"
            val hash = MessageDigest.getInstance("SHA-256").digest(records.toByteArray())
            val manifest = JSONObject(original.getValue("manifest.json"))
            manifest.getJSONObject("sha256").put("records.jsonl", hash.joinToString("") { "%02x".format(it) })
            val altered = temp.newFile()
            ZipOutputStream(altered.outputStream()).use { zip ->
                for ((name, content) in original + mapOf("records.jsonl" to records, "manifest.json" to manifest.toString())) {
                    zip.putNextEntry(ZipEntry(name))
                    zip.write(content.toByteArray())
                    zip.closeEntry()
                }
            }
            assertThrows(InvalidPhoneArchive::class.java) {
                readCloudPhoneArchive(altered::inputStream, temp.root, publish = { error("Invalid archive reached publication") }) {
                    error("Invalid record reached the library")
                }
            }
        }
    }
}
