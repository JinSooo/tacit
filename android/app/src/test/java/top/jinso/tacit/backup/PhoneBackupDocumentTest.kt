package top.jinso.tacit.backup

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.nio.ByteBuffer
import java.time.Instant
import java.time.ZoneId
import java.util.zip.ZipInputStream
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.data.*

class PhoneBackupDocumentTest {
    @get:Rule val cache = TemporaryFolder()
    private val key = newPhoneBackupKey()
    private val epoch = "fixture.before"
    private var local = "new-phone.empty"
    private val pcm = Random(19).nextBytes(32_000)
    private val document get() = PhoneBackupDocument(cache.root, { local })
    private val fixture = File("../../schema/fixtures/phone-export/records.jsonl")
    private val voice = { listOf(PhoneClip(2000) { pcm.copyOf() }, PhoneClip(3000) { pcm.copyOf() }) }
    private val archive: (OutputStream) -> Unit = { output ->
        writePhoneArchive({ output }, {}, "android-fixture", true, ZoneId.of("UTC"), Instant.EPOCH, {
            val (root, edit) = fixture.readLines().map(::JSONObject)
            fun another(n: Int) = JSONObject(root.toString()).put("id", root.getString("id").dropLast(1) + n)
                .put("source_ref", "fictional-$n")
            sequenceOf(
                PhoneExportRow(root, false, false, false, state = PhoneArchiveState.SUMMARY_EXCLUDED),
                PhoneExportRow(edit, false, false, false, state = PhoneArchiveState.CORRECTION_CONFLICT),
                PhoneExportRow(another(3).put("sensitivity", "private"), false, false, true),
                PhoneExportRow(another(4), false, true, false),
                PhoneExportRow(another(5), true, false, false),
            )
        }, cloudSnapshot = true)
    }

    @After fun noRecoveryFilesRemain() = assertTrue(cache.root.list().orEmpty().isEmpty())

    private class Destination {
        val output = ByteArrayOutputStream()
        var removed = 0
        val bytes get() = output.toByteArray()
        fun target(
            open: () -> OutputStream = { output }, read: () -> ByteArray = { bytes },
        ) = PhoneDocumentTarget(open, { read().inputStream() }) { removed++; output.reset() }
    }

    private fun save(
        out: Destination = Destination(), target: PhoneDocumentTarget = out.target(),
        source: (OutputStream) -> Unit = archive, clips: () -> List<PhoneClip> = voice,
        verifyBlock: () -> Unit = {}, verify: () -> Unit = {},
    ): ByteArray {
        runBlocking { target.create { document.save(key, target, epoch, source, clips, verifyBlock, verify) } }
        assertEquals(0, out.removed)
        return out.bytes
    }

    private fun inspect(data: ByteArray, secret: String = key) =
        document.read(secret, { data.inputStream() }, DocumentPart.PREVIEW, null) { _, point -> point }

    @Test fun aDateLimitsTheZipButCannotSkipAuthenticationOfUnselectedData() {
        val file = save(clips = { listOf(
            PhoneClip(2_000) { pcm.copyOf() }, PhoneClip(90_000_000) { ByteArray(400) { 1 } },
        ) })
        val point = inspect(file)
        val days = document.read(key, { file.inputStream() }, DocumentPart.PREVIEW, point) { backup, current ->
            backup.recordingDays(current, { local }, ZoneId.of("UTC"))
        }
        val day = days.last()
        val output = ByteArrayOutputStream()
        document.read(key, { file.inputStream() }, DocumentPart.AUDIO, point, day) { backup, current ->
            backup.exportAudio(cache.root, current, { local }, day) { output }
        }
        ZipInputStream(output.toByteArray().inputStream()).use { zip ->
            assertTrue(zip.nextEntry.name.endsWith(".wav"))
            assertArrayEquals(pcm, zip.readBytes().drop(44).toByteArray())
            assertNull(zip.nextEntry)
        }
        val changed = file.clone()
        val skipped = changed.toString(Charsets.ISO_8859_1).indexOf("-pcm-" + days.first().ids.single()) + 5 + 64 + 4
        assertTrue(skipped > 73)
        changed[skipped] = (changed[skipped].toInt() xor 1).toByte()
        assertThrows(CloudFailure::class.java) {
            document.read(key, { changed.inputStream() }, DocumentPart.AUDIO, point, day) { _, _ ->
                error("Unselected audio changed")
            }
        }
    }

    @Test fun inspectAllContentsBeforeRestoringWithOnlyOnePassOverTheDocument() {
        val data = save()
        var opens = 0
        val checked = document.read(key, { opens++; data.inputStream() }, DocumentPart.VERIFY, null) { backup, point ->
            backup.inspectRecovery(cache.root, point, { local })
        }
        assertEquals(1, opens)
        assertEquals(3, checked.records)
        assertEquals(2, checked.point.clips)
        val damaged = data.clone()
        val audio = data.toString(Charsets.ISO_8859_1).indexOf("-pcm-") + 5 + 64 + 4
        damaged[audio] = (damaged[audio].toInt() xor 1).toByte()
        assertThrows(CloudFailure::class.java) {
            document.read(key, { damaged.inputStream() }, DocumentPart.VERIFY, null) { _, _ -> error("bad audio accepted") }
        }
        local = "fixture.after"
        assertThrows(CloudFailure::class.java) {
            document.read(key, { data.inputStream() }, DocumentPart.VERIFY, null) { _, _ -> error("deleted point accepted") }
        }
    }

    @Test fun portableSnapshotRestoresOnlyEligibleTextAndSavesPrivateAudioSeparately() {
        val data = save()
        val raw = data.toString(Charsets.ISO_8859_1)
        for (plaintext in listOf("paper forest", "android-fixture", "fictional-3", epoch, key, key.substringAfter('='),
            pcm.copyOf(32).toString(Charsets.ISO_8859_1))) assertFalse(raw.contains(plaintext))
        val point = inspect(data)
        assertEquals(PhoneScope.All, point.scope)
        assertEquals(2, point.clips)
        assertEquals(1, Regex("-pcm-").findAll(raw).count()) // two references to one encrypted block
        val records = linkedMapOf<String, PhoneArchiveRecord>()
        val deleted = hashSetOf<String>()
        fun restore() = document.read(key, { data.inputStream() }, DocumentPart.TEXT, point) { backup, selected ->
            backup.restoreText(cache.root, selected, { local }) { input ->
                readCloudPhoneArchive({ input }, cache.root, publish = { it() }) { item ->
                    admitPhoneArchiveRecord(item.record, records::containsKey, deleted::contains) {
                        records[it.getString("id")] = item
                        true
                    }
                }
            }
        }
        assertEquals(PhoneImportResult(3, 0), restore())
        assertEquals(listOf(PhoneArchiveState.SUMMARY_EXCLUDED, PhoneArchiveState.CORRECTION_CONFLICT, PhoneArchiveState.NORMAL),
            records.values.map { it.state })
        assertEquals("private", records.values.last().record.getString("sensitivity"))
        assertEquals(PhoneImportResult(0, 3), restore())
        deleted += records.keys.first()
        records.clear()
        assertEquals(PhoneImportResult(1, 2), restore())
        assertEquals("fictional-3", records.values.single().record.getString("source_ref"))
        val audio = Destination()
        var opens = 0
        document.read(key, { opens++; data.inputStream() }, DocumentPart.AUDIO, point) { backup, selected ->
            audio.target().writeVerified({}) { open ->
                backup.exportAudio(cache.root, selected, { local }) {
                    assertTrue(cache.root.list().orEmpty().none { it.startsWith("phone-recovery-") })
                    open()
                }
            }
        }
        assertEquals(1, opens)
        ZipInputStream(audio.bytes.inputStream()).use { zip ->
            repeat(2) {
                assertTrue(zip.nextEntry.name.endsWith("-$it.wav"))
                val wav = zip.readBytes()
                assertEquals("RIFF", String(wav, 0, 4))
                assertArrayEquals(pcm, wav.copyOfRange(44, wav.size))
            }
            assertNull(zip.nextEntry)
        }
    }

    @Test fun multipleTextBlocksAndNoAudioStillRequireTheFullDocument() {
        val body = Random(1).nextBytes(2_100_000)
        val bytes = save(source = { it.write(body) }, clips = { emptyList() })
        val point = inspect(bytes)
        assertEquals(0, point.clips)
        document.read(key, { bytes.inputStream() }, DocumentPart.TEXT, point) { backup, selected ->
            assertArrayEquals(body, backup.restoreText(cache.root, selected, { local }) { it.readBytes() })
            assertThrows(CloudFailure::class.java) {
                backup.exportAudio(cache.root, selected, { local }) { error("Opened empty ZIP") }
            }
        }
    }

    @Test fun wrongKeyTruncationTamperingAndExtraDataNeverReachRestoreOrOutput() {
        val data = save()
        val point = inspect(data)
        val raw = data.toString(Charsets.ISO_8859_1)
        val cases = mutableListOf(byteArrayOf(), data.copyOf(8), data.copyOf(data.size / 2), data.copyOf(data.size - 1),
            data.copyOf(data.size - 33), data + byteArrayOf(0))
        for (pattern in listOf("-text-", "-pcm-", "-point-", "-index")) {
            val offset = raw.indexOf(pattern) + pattern.length + (if (pattern == "-index") 0 else 64) + 4
            cases += data.copyOf().also { it[offset] = it[offset].inc() }
        }
        cases += data.copyOf().also { it[0] = it[0].inc() }
        cases += data.copyOf().also { it[it.lastIndex] = it.last().inc() }
        for ((bytes, secret) in cases.map { it to key } + listOf(data to "invalid", data to newPhoneBackupKey())) {
            for (part in DocumentPart.entries) {
                val failure = assertThrows(CloudFailure::class.java) {
                    document.read(secret, { bytes.inputStream() }, part, point) { _, _ -> error("Unverified restore") }
                }
                assertEquals(CloudIssue.INVALID, failure.issue)
                assertFalse(failure.message.orEmpty().contains(secret))
            }
        }
    }

    @Test fun namesAreNeverPathsAndLengthChecksRunBeforeReadingThePayload() {
        val data = save()
        val start = data.toString(Charsets.ISO_8859_1).indexOf("tacit-phone-v1-")
        val end = start + data[start - 1].toInt()
        for (name in listOf("../outside", "/absolute", "a\\b", "a%2fb", "a\u0000b")) {
            val bad = data.copyOf()
            name.toByteArray().copyInto(bad, end - 64)
            assertEquals(CloudIssue.INVALID, assertThrows(CloudFailure::class.java) { inspect(bad) }.issue)
        }
        for (size in listOf(-1, 0, 28, 1024 * 1024 + 29, Int.MAX_VALUE)) {
            val bad = ByteBuffer.wrap(data.copyOf(end + 4)).putInt(end, size).array()
            assertEquals(CloudIssue.INVALID, assertThrows(CloudFailure::class.java) { inspect(bad) }.issue)
        }
        val next = end + 4 + ByteBuffer.wrap(data).getInt(end)
        val duplicate = data.copyOfRange(0, next) + data.copyOfRange(start - 1, data.size)
        assertEquals(CloudIssue.INVALID, assertThrows(CloudFailure::class.java) { inspect(duplicate) }.issue)
    }

    @Test fun revokedReplacedAndLocallyWithdrawnPointsFailBeforeWriting() {
        val bytes = save()
        val selected = inspect(bytes)
        val replacement = save(clips = { emptyList() })
        assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) {
            document.read(key, { replacement.inputStream() }, DocumentPart.TEXT, selected) { _, _ -> error("Replaced") }
        }.issue)
        local = epoch
        assertEquals(selected, inspect(bytes))
        local = "fixture.after"
        for (part in DocumentPart.entries) {
            assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) {
                document.read(key, { bytes.inputStream() }, part, selected) { _, _ -> error("Revoked") }
            }.issue)
        }
        local = epoch
        val journal = object : PhoneIndexJournal {
            override fun read(id: String): ByteArray = byteArrayOf(0)
            override fun remember(id: String, receipt: ByteArray) = error("Wrote cloud receipt")
            override fun forget(id: String) = error("Removed cloud receipt")
            override fun idsStartingWith(prefix: String) = emptyList<String>()
        }
        val guarded = PhoneBackupDocument(cache.root, { local }, journal = journal)
        assertThrows(CloudFailure::class.java) {
            guarded.read(key, { bytes.inputStream() }, DocumentPart.TEXT, selected) { _, _ -> error("Ignored receipt") }
        }
    }

    @Test fun cancelledChangedAndSilentlyTruncatedWritesDiscardOnlyTheNewDocument() {
        for (failure in listOf("short", "changed", "close", "open", "denied", "cancel", "during", "after")) {
            val out = Destination()
            var checks = 0
            val target = out.target(open = {
                when (failure) {
                    "open" -> throw IOException()
                    "close" -> object : ByteArrayOutputStream() { override fun close() = throw IOException() }
                    else -> out.output
                }
            }, read = {
                when (failure) {
                    "short" -> out.bytes.copyOf(out.bytes.size - 1)
                    "changed" -> out.bytes.apply { this[10] = this[10].inc() }
                    "denied" -> throw SecurityException()
                    else -> out.bytes
                }
            })
            assertThrows(failure, Exception::class.java) {
                save(out, target, verifyBlock = {
                    when (failure) {
                        "cancel" -> throw CancellationException()
                        "during" -> throw PhoneArchiveChanged()
                    }
                }, verify = { if (++checks == 2 && failure == "after") throw PhoneArchiveChanged() })
            }
            assertEquals(failure, 1, out.removed)
            assertEquals(failure, 0, out.bytes.size)
        }
    }

    @Test fun deletionAfterInspectionStillBlocksTextAndUnencryptedAudioBeforePublication() {
        val bytes = save()
        val point = inspect(bytes)
        local = epoch
        for (part in listOf(DocumentPart.TEXT, DocumentPart.AUDIO)) {
            document.read(key, { bytes.inputStream() }, part, point) { backup, selected ->
                var checks = 0
                val deletion = { if (++checks == 1) epoch else "fixture.deleted" }
                val failure = assertThrows(CloudFailure::class.java) {
                    if (part == DocumentPart.TEXT) {
                        backup.restoreText(cache.root, selected, deletion) { error("Started import") }
                    } else {
                        backup.exportAudio(cache.root, selected, deletion) { error("Created plaintext") }
                    }
                }
                assertEquals(CloudIssue.CHANGED, failure.issue)
            }
        }
    }

    @Test fun cleanupIncludesFailuresBeforeStreamOpenAndReportsAProviderRefusal() {
        val destination = Destination()
        val busy = assertThrows(CloudFailure::class.java) {
            runBlocking { destination.target().create { throw CloudFailure(CloudIssue.BUSY) } }
        }
        assertEquals(CloudIssue.BUSY, busy.issue)
        assertEquals(1, destination.removed)
        val denied = PhoneDocumentTarget({ error("Should not open") }, { error("Should not read") }) { throw IOException() }
        val cancel = assertThrows(CancellationException::class.java) {
            runBlocking { denied.create { throw CancellationException() } }
        }
        assertTrue(cancel.suppressed.single() is IncompleteDocument)
    }

    @Test fun cancellingAnOpenOrLosingReadAccessDoesNotReturnAResult() {
        val data = save()
        var active = true
        val cancelled = PhoneBackupDocument(cache.root, { local }, { if (!active) throw CancellationException() })
        assertThrows(CancellationException::class.java) {
            cancelled.read(key, { active = false; data.inputStream() }, DocumentPart.AUDIO, null) { _, _ -> error("Cancelled") }
        }
        assertThrows(SecurityException::class.java) {
            document.read(key, { throw SecurityException() }, DocumentPart.PREVIEW, null) { _, _ -> error("Denied") }
        }
    }
}
