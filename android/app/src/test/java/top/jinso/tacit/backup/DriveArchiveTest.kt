package top.jinso.tacit.backup

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.CancellationException
import java.util.zip.ZipInputStream
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.audio.AudioLedger
import top.jinso.tacit.audio.PLAYBACK_ONLY
import top.jinso.tacit.audio.SAMPLE_RATE
import top.jinso.tacit.audio.audioPublication
import top.jinso.tacit.audio.jvmAudioStore
import top.jinso.tacit.data.DriveJoin
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.PhoneExportRow
import top.jinso.tacit.data.forEncryptedBackup
import top.jinso.tacit.data.readCloudPhoneArchive
import top.jinso.tacit.data.writePhoneArchive
import top.jinso.tacit.sync.DeviceStatus
import top.jinso.tacit.sync.MacUnavailable
import top.jinso.tacit.sync.base64url
import top.jinso.tacit.sync.decode64

class DriveArchiveTest {
    @get:Rule val temp = TemporaryFolder()
    private val device = "android-fixture"
    private val start = Instant.parse("2026-12-11T04:05:06Z").toEpochMilli()
    private val day = 86_400_000L
    private val key = newPhoneBackupKey()
    private fun marker(withdrawals: String = "", privacy: String = "", owner: String = "phone"): String {
        fun digest(value: String) = java.util.Base64.getUrlEncoder().encodeToString(sha256(value.toByteArray()))
        return listOf(owner, digest(withdrawals), digest(privacy)).joinToString(".")
    }
    private val newPhone = marker(owner = "new-phone")
    private val roots = listOf("01KA0000000000000000000001", "01KA0000000000000000000002")
    private val clips = listOf("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222")
    private val samples = List(2) { i -> ShortArray(SAMPLE_RATE) { (it * 29 + i * 23).toShort() } }
    private fun pcm(i: Int, from: Int = 0, to: Int = SAMPLE_RATE): ByteArray =
        ByteBuffer.allocate((to - from) * 2).order(ByteOrder.LITTLE_ENDIAN)
            .apply { asShortBuffer().put(samples[i], from, to - from) }.array()

    // Exercise the actual transport, including the finish callback *after*
    // staging. Only the far end of this isolated direct connection is a fake.
    private class Computer {
        val objects = mutableMapOf<String, ByteArray>()
        val writes = mutableListOf<String>()
        val reads = mutableListOf<String>()
        val heads = mutableListOf<String>()
        val index get() = objects.keys.single { it.endsWith("-index") }
        var onRead: (String) -> Unit = {}
        var onIndex: (String) -> Unit = {}
        var available = true
        private val slot = "55555555-5555-4555-8555-555555555555"
        private val upload = "66666666-6666-4666-8666-666666666666"
        private var pending = JSONObject()
        private var buffer = ByteArrayOutputStream()

        fun storage(): PhoneStorage = DriveTransfer(slot) { operation, body ->
            check(operation == "backup.transfer")
            val action = body.getString("action")
            if (action == "status") return@DriveTransfer DriveJoin(slot).json()
                .put("available", true).put("archive", available).put("archive_session", "b".repeat(64))
            check(body.getString("slot") == slot && body.getString("session") == "b".repeat(64))
            if (!available) throw DeviceStatus(403, operation)
            val result = JSONObject()
            when (action) {
                "archive-read" -> {
                    val name = body.getString("name")
                    val head = body.getBoolean("head")
                    (if (head) heads else reads).add(name)
                    onRead(name)
                    val value = objects[name] ?: return@DriveTransfer result.put("found", false)
                    result.put("found", true).put("bytes", value.size).put("tag", sha256(value).hexText())
                    if (!head) result.put("offset", 0).put("data", value.base64url())
                    result
                }
                "archive-begin" -> {
                    pending = body
                    buffer = ByteArrayOutputStream()
                    if (body.getString("name").endsWith("-index")) onIndex("begin")
                    result.put("upload", upload).put("chunk_bytes", 524288)
                }
                "archive-chunk" -> {
                    check(body.getInt("offset") == buffer.size())
                    buffer.write(body.getString("data").decode64())
                    if (pending.getString("name").endsWith("-index")) onIndex("chunk")
                    result.put("next", buffer.size())
                }
                "archive-finish" -> {
                    val name = pending.getString("name")
                    val bytes = buffer.toByteArray()
                    val hash = sha256(bytes).hexText()
                    check(hash == body.getString("sha256") && hash == pending.getString("sha256"))
                    val prior = objects[name]
                    if (name.endsWith("-index")) onIndex("finish")
                    if (pending.optBoolean("create")) {
                        if (prior != null) throw DeviceStatus(409, operation)
                    } else {
                        check(name.endsWith("-index"))
                        if (prior == null || pending.getString("prior") != sha256(prior).hexText())
                            throw DeviceStatus(409, operation)
                    }
                    writes.add(name)
                    objects[name] = bytes
                    if (name.endsWith("-index")) onIndex("renamed")
                    result.put("bytes", bytes.size).put("tag", hash)
                }
                "archive-abort" -> result
                else -> error("Unexpected action")
            }
        }.archiveStorage("b".repeat(64)) {}
    }

    private class Journal : PhoneIndexJournal {
        val receipts = mutableMapOf<String, ByteArray>()
        override fun idsStartingWith(prefix: String) = receipts.keys.filter { it.startsWith(prefix) }
        override fun read(id: String) = receipts[id]
        override fun remember(id: String, receipt: ByteArray) { receipts[id] = receipt }
        override fun forget(id: String) { receipts.remove(id) }
    }

    private inner class Phone {
        val disk = jvmAudioStore(temp.newFolder(), { SecretKeySpec(ByteArray(32) { 27 }, "AES") })
        val computer = Computer()
        val journal = Journal()
        val receipts = mutableMapOf<String, SealedPhoneLines>()
        val records = mutableMapOf<String, JSONObject>()
        val denied = mutableSetOf<String>()
        var epoch = marker()
        var plan = DriveArchivePlan().request()
        var now = start + day + 6000L
        var pendingDelete = false
        var commitFailure = false

        init {
            disk.addConversation(JSONObject().put("id", "scene").put("labels", JSONObject().put("voice", 1)))
            for (i in 0..1) {
                val id = clips[i]
                val root = roots[i]
                val words = if (i == 0) "山坡上开了花。" else "把画框放回书架。"
                disk.add(samples[i], start + i * day, captureRun = "run-$i", id = id)
                val row = JSONObject().put("start", 601).put("length", 1300).put("speaker", "voice").put("text", words)
                val clip = disk.clip(id)!!.put("analyzed", true).put("conversation", "scene")
                    .put("utterances", JSONArray(listOf(row)))
                val publication = checkNotNull(audioPublication(clip, listOf(row), ZoneOffset.UTC) { "我" })
                AudioLedger(disk).persistTranscript(clip, root)
                row.put("done", true).put("record", root).remove("text")
                disk.save(clip)
                records[root] = JSONObject().put("schema", 1).put("id", root).put("device", device)
                    .put("source", "android.audio").put("source_ref", sha256("$device:android.audio:audio:$id".toByteArray()).hexText())
                    .put("kind", "span").put("title", "山坡写生").put("body", publication.body)
                    .put("t_start", Instant.ofEpochMilli(publication.start).toString())
                    .put("t_end", Instant.ofEpochMilli(publication.end).toString())
                    .put("capture", JSONObject().put("method", "asr")).put("sensitivity", "normal").put("redactions", 0)
                    .put("context", JSONObject().put("extra", JSONObject().put("conversation_scene_id", "scene")))
            }
        }

        fun eligible(id: String, root: String) = root !in denied && records[root]?.optString("sensitivity") == "normal" &&
            roots.indexOf(root) == clips.indexOf(id)

        fun save(): PhonePoint {
            val staged = mutableListOf<SealedPhoneLines>()
            val captured = epoch
            val index = plan.writer()
            return PhoneBackup(computer.storage(), key, journal = journal, currentEpoch = { epoch },
                directory = index).use { backup ->
                backup.publishArchive(plan, captured, { out, observe ->
                    writePhoneArchive({ out }, {}, device, true, ZoneOffset.UTC, Instant.EPOCH, {
                        records.values.asSequence().map { PhoneExportRow(JSONObject(it.toString()), false, false,
                            it.optString("sensitivity") == "private") }
                    }, cloudSnapshot = true, onArchivedAudio = observe)
                }, {
                    if (pendingDelete) throw CloudFailure(CloudIssue.AUDIO_CLEANUP)
                    PhoneRecordings(Any(), disk, { 0 }, ::eligible, forArchive = true) {}
                }, receipts::get, ::eligible, {
                    if (epoch != captured) throw PhoneArchiveChanged()
                }, { staged.addAll(it) }, now) { catalog, receipt, retained ->
                    if (commitFailure) throw PhoneArchiveChanged()
                    check(journal.receipts.remove(receipt) != null)
                    receipts.entries.removeIf { it.value.point == catalog.points.first() || it.value.point !in catalog.points }
                    for (row in staged) receipts[row.root] = row
                    plan = plan.published(now, epoch, catalog, retained, index.audit)
                }
            }
        }

        fun access(i: Int): PhoneLineAccess {
            val root = roots[i]
            cloudCheck(plan.readable && eligible(clips[i], root), CloudIssue.CHANGED)
            return PhoneLineAccess(records.getValue(root), epoch, checkNotNull(plan.digest),
                receipts[root] ?: throw CloudFailure(CloudIssue.CHANGED), fromArchive = true)
        }
        fun line(i: Int) = PhoneBackup(null, key).use { it.localLines(access(i)).getValue(0) }
        fun play(target: PhoneLine): ByteArray {
            val index = clips.indexOf(target.first.clip)
            lateinit var result: ByteArray
            lateinit var live: ByteArray
            PhoneBackup(computer.storage(), key, journal = journal, directory = ArchiveIndex(target.catalog)).use { backup ->
                backup.readLine(target, { it(access(index)) }) { pcm ->
                    live = pcm
                    result = pcm.copyOf()
                }
            }
            assertTrue(live.all { it == 0.toByte() })
            return result
        }
        fun list(secret: String = key) = PhoneBackup(computer.storage(), secret, directory = ArchiveIndex()).use {
            it.archiveSelection { newPhone }
        }
        fun inspect(point: PhonePoint, selected: ArchiveSelection = list()) =
            PhoneBackup(computer.storage(), key, directory = ArchiveIndex(selected.digest)).use {
                it.inspectArchive(temp.root, point, { newPhone }, ZoneOffset.UTC)
            }

        fun export(checked: ArchiveInspection, day: PhoneAudioDay) = ByteArrayOutputStream().also { zip ->
            PhoneBackup(computer.storage(), key, directory = ArchiveIndex(plan.digest)).use {
                it.exportAudio(temp.root, checked.point, { newPhone }, day) { zip }
            }
        }.toByteArray()
    }

    @Test fun twoDaysThenOneKeepsOldSamplesAnOldPointAndAnIndependentRestore(): Unit = with(Phone()) {
        val first = save()
        assertEquals(2, first.clips)
        val old = line(0)
        assertTrue(old.fromArchive)
        assertNotNull(old.standaloneTag)
        val bytes = computer.objects.filterKeys { "-pcm-" in it }
        assertEquals(2, bytes.size)
        assertTrue(computer.objects.values.none { String(it).contains("山坡上开了花") })
        val initial = list()
        disk.prune(1, start + day + day / 2)
        assertEquals(clips[1], disk.clips().single().getString("id"))
        now += day
        computer.writes.clear()
        val second = save()
        assertEquals(1, second.clips)
        assertEquals(2, plan.points)
        assertEquals(0, computer.writes.count { "-pcm-" in it || "-text-" in it })
        bytes.forEach { (name, content) -> assertArrayEquals(content, computer.objects[name]) }
        val selected = list()
        assertEquals(listOf(second, first), selected.points)
        assertTrue(selected.accepts(initial.revision, initial.digest))
        assertFalse(initial.accepts(selected.revision, selected.digest))
        assertFalse(selected.accepts(selected.revision, initial.digest))
        assertThrows(CloudFailure::class.java) { inspect(first, initial) }
        assertThrows(CloudFailure::class.java) { play(old) }
        val recovered = line(0)
        assertEquals(first, recovered.point)
        computer.reads.clear()
        assertArrayEquals(pcm(0, 601, 1901), play(recovered))
        assertEquals(1, computer.reads.count { "-pcm-" in it })
        assertTrue(computer.reads.none { "-text-" in it })
        val verified = inspect(first, selected)
        assertEquals(2, verified.records)
        assertEquals(0, verified.incomplete)
        assertEquals(listOf("2026-12-12", "2026-12-11"), verified.days.map { it.date.toString() })
        assertEquals(1, inspect(second).days.single().clips)
        computer.reads.clear()
        ZipInputStream(export(verified, verified.days.last()).inputStream()).use { wav ->
            assertTrue(wav.nextEntry.name.endsWith(".wav"))
            val file = wav.readBytes()
            assertEquals("RIFF", String(file, 0, 4))
            assertArrayEquals(pcm(0), file.copyOfRange(44, file.size))
            assertNull(wav.nextEntry)
        }
        assertEquals(1, computer.reads.count { "-pcm-" in it })
        val restored = mutableListOf<String>()
        PhoneBackup(computer.storage(), key, directory = ArchiveIndex(selected.digest)).use { reader ->
            reader.restoreText(temp.root, first, { newPhone }) { stream ->
                readCloudPhoneArchive({ stream }, temp.root, {}, publish = { it() }, insert = { row ->
                    restored += row.record.getString("id")
                    true
                })
            }
        }
        assertEquals(roots, restored)
        assertThrows(CloudFailure::class.java) { list(newPhoneBackupKey()) }
    }

    @Test fun aNewBackupChecksOlderSoundEvenAfterTheLastLocalCopyExpires(): Unit = with(Phone()) {
        val first = save()
        val oldBlock = computer.objects.keys.single { it.endsWith(line(0).first.id) }
        disk.prune(1, start + 3 * day)
        assertTrue(disk.clips().isEmpty())
        computer.reads.clear()
        computer.writes.clear()
        now += day
        val latest = save()
        assertEquals(0, latest.clips)
        assertTrue(computer.reads.contains(oldBlock))
        assertEquals(ArchiveAudit(first.id, 0, 3), plan.audit)
        assertTrue(computer.writes.none { "-pcm-" in it })
        assertEquals(listOf(latest, first), list().points)
    }

    @Test fun corruptOldSoundDoesNotStopNewBackupsOrLoseTheWarningAtTheNextGoodPoint(): Unit = with(Phone()) {
        val original = save()
        val oldBlock = computer.objects.keys.single { it.endsWith(line(0).first.id) }
        val good = computer.objects.getValue(oldBlock).copyOf()
        computer.objects.getValue(oldBlock)[15]++
        disk.prune(1, start + 3 * day)
        computer.writes.clear()
        now += day
        val latest = save()
        assertEquals(ArchiveState.WRITTEN, plan.state)
        assertEquals(original.id, plan.audit?.damaged)
        assertEquals(2, plan.points)
        plan = DriveArchivePlan.read(JSONObject(plan.json().toString()))
        now += day
        save()
        assertEquals(latest.id, plan.audit?.after)
        assertEquals(original.id, plan.audit?.damaged)
        assertTrue(computer.writes.none { "-pcm-" in it })
        computer.objects[oldBlock] = good
        now += day
        save()
        assertEquals(original.id, plan.audit?.after)
        assertNull(plan.audit?.damaged)
        assertArrayEquals(pcm(0, 601, 1901), play(line(0)))
    }

    @Test fun spotChecksRotateWithinLargePointsAndACleanRetryCannotHideAnotherFailure() {
        val a = "a".repeat(64)
        val b = "b".repeat(64)
        fun point(id: String) = JSONObject().put("id", id).put("time", start).put("clips", 8)
            .put("audio", true).put("private", true)
        val points = listOf(point(b), point(a))
        val seen = mutableListOf<String>()
        val damaged = mutableSetOf(a, b)
        fun inspect(previous: ArchiveAudit?): ArchiveAudit {
            seen.clear()
            return checkNotNull(auditArchive(previous, points, { current ->
                JSONObject().put("text", JSONArray(listOf("t0", "t1")))
                    .put("clips", JSONArray((0..7).map { JSONObject().put("id", current.id + it) }))
            }) { _, id ->
                seen.add(id)
                if (id.dropLast(1) in damaged) throw CloudFailure(CloudIssue.MISSING)
            })
        }
        val one = inspect(null)
        assertEquals(a, one.after)
        val two = inspect(one)
        assertEquals(setOf(a, b), two.problems.keys)
        val retry = DriveArchivePlan(audit = two).request().request(start).audit!!
        val restored = ArchiveAudit.read(JSONObject(retry.json().toString()))
        assertTrue(restored.retry)
        val fixed = checkNotNull(restored.damaged)
        damaged.remove(fixed)
        val result = inspect(restored)
        assertEquals(damaged, result.problems.keys)
        assertEquals(two.after, result.after)
        assertEquals(listOf("t0", fixed + 0, fixed + 1, fixed + 2, fixed + 3), seen)
        damaged.clear()
        val clean = inspect(inspect(result))
        assertTrue(clean.problems.isEmpty())
        val rotated = inspect(clean)
        assertEquals(5, rotated.checked)
        assertEquals(listOf("t0", a + 0, a + 1, a + 2, a + 3), seen)
        inspect(inspect(rotated))
        assertEquals(listOf("t1", a + 4, a + 5, a + 6, a + 7), seen)
    }

    @Test fun anInterruptedSampleCannotAdvanceThePointerOrPublishAnUncheckedIndex(): Unit = with(Phone()) {
        save()
        disk.prune(1, start + 3 * day)
        val before = plan
        val index = computer.objects.getValue(computer.index)
        now += day
        computer.onRead = { if ("-pcm-" in it) throw IOException("offline") }
        assertEquals(CloudIssue.OFFLINE, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertEquals(before, plan)
        assertArrayEquals(index, computer.objects[computer.index])
        computer.onRead = {}
        save()
        assertEquals(3, plan.audit?.checked)
        epoch = marker("fresh-withdrawal")
        save()
        assertNull(plan.audit)
    }

    @Test fun repeatedPublicationReusesBlocksAndNeverOverwritesDamagedPcm(): Unit = with(Phone()) {
        val first = save()
        now += day
        computer.writes.clear()
        val second = save()
        assertEquals(first.id, second.id)
        assertEquals(listOf(computer.index), computer.writes)
        assertEquals(listOf(second), list().points)
        assertEquals(second, line(0).point)
        val block = computer.objects.keys.single { it.endsWith(line(0).first.id) }
        val bad = computer.objects.getValue(block).apply { this[15]++ }.copyOf()
        computer.writes.clear()
        assertEquals(CloudIssue.INVALID, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertTrue(computer.writes.isEmpty())
        assertArrayEquals(bad, computer.objects[block])
        assertThrows(CloudFailure::class.java) { play(line(0)) }
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
    }

    @Test fun oneBrokenDayAndMissingTextDoNotPreventSavingOtherVerifiedDays(): Unit = with(Phone()) {
        val point = save()
        val good = inspect(point)
        val broken = computer.objects.keys.single { it.endsWith(line(0).first.id) }
        computer.objects.remove(broken)
        val partial = inspect(point)
        assertEquals(2, partial.records)
        assertEquals(1, partial.incomplete)
        assertEquals(good.days.first().date, partial.days.single().date)
        assertThrows(CloudFailure::class.java) { export(good, good.days.last()) }
        computer.objects.keys.removeIf { "-text-" in it }
        val audio = inspect(point)
        assertNull(audio.records)
        assertEquals(1, audio.incomplete)
        assertTrue(export(audio, audio.days.single()).size > 44)
        val manifest = computer.objects.keys.single { "-point-" in it }
        computer.objects.getValue(manifest)[5]++
        assertThrows(CloudFailure::class.java) { inspect(point) }
        assertThrows(CloudFailure::class.java) { export(audio, audio.days.single()) }
    }

    @Test fun unrelatedWithdrawalKeepsOnlyAuthorizedExpiredBlocksWithNoDownloadOrNewPcm(): Unit = with(Phone()) {
        val old = save()
        val first = line(0)
        val second = line(1)
        disk.prune(1, start + 3 * day)
        assertTrue(disk.clips().isEmpty())
        epoch = marker("deleted-other-source")
        computer.writes.clear()
        computer.reads.clear()
        val rebased = save()
        assertEquals(2, rebased.clips)
        assertEquals(2, computer.writes.count { it == computer.index })
        assertTrue((computer.reads + computer.writes).none { "-pcm-" in it })
        assertEquals(listOf(rebased), list().points)
        assertThrows(CloudFailure::class.java) { inspect(old) }
        assertThrows(CloudFailure::class.java) { play(first) }
        assertArrayEquals(pcm(0, 601, 1901), play(line(0)))
        assertEquals(first.first.id, line(0).first.id)
        assertEquals(second.first.id, line(1).first.id)
        records.remove(roots[0])
        epoch = marker("deleted-voice")
        val after = save()
        assertEquals(1, after.clips)
        assertEquals(1, inspect(after).records)
        assertEquals(setOf(roots[1]), receipts.keys)
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
        assertThrows(CloudFailure::class.java) { play(first) }
        assertThrows(CloudFailure::class.java) { play(second) }
    }

    @Test fun privateChangedOrUnprovenExpiredAudioCannotCrossAWithdrawal(): Unit = with(Phone()) {
        save()
        val before = line(0)
        disk.prune(1, start + 3 * day)
        records.getValue(roots[0]).put("sensitivity", "private")
        records.getValue(roots[1]).put("body", "这条文字已经修改。")
        epoch = marker(privacy = "private")
        val after = save()
        assertEquals(0, after.clips)
        assertTrue(receipts.isEmpty())
        assertThrows(CloudFailure::class.java) { play(before) }
        assertTrue(inspect(after).days.isEmpty())
    }

    @Test fun revokeBeforeOpeningRecorderAndRetryAfterCleanup(): Unit = with(Phone()) {
        save()
        val before = line(0)
        disk.prune(1, start + 3 * day)
        epoch = marker("deleting")
        pendingDelete = true
        records.remove(roots[0])
        assertEquals(CloudIssue.AUDIO_CLEANUP, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertTrue(list().points.isEmpty())
        assertThrows(CloudFailure::class.java) { play(before) }
        pendingDelete = false
        val after = save()
        assertEquals(1, after.clips)
        assertEquals(listOf(after), list().points)
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
        assertTrue(journal.receipts.isEmpty())
    }

    @Test fun firstCreateTimeoutCancellationAndLostFinalReplyDoNotLeaveAnUnconditionalSlot() {
        for (whenLost in listOf("begin", "chunk", "finish", "renamed")) with(Phone()) {
            computer.onIndex = {
                if (it == whenLost) {
                    if (it == "chunk") throw CancellationException()
                    throw IOException("fixture disconnect")
                }
            }
            if (whenLost == "chunk") assertThrows(CancellationException::class.java) { save() }
            else assertEquals(CloudIssue.OFFLINE, assertThrows(CloudFailure::class.java) { save() }.issue)
            assertFalse(plan.readable)
            assertTrue(receipts.isEmpty())
            assertTrue(journal.receipts.isNotEmpty())
            assertTrue(journal.receipts.keys.all { "-archive-publishing-" in it })
            computer.onIndex = {}
            val point = save()
            assertEquals(listOf(point), list().points)
            assertTrue(journal.receipts.isEmpty())
            assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
        }
    }

    @Test fun aFailedLocalCommitOrLostCasReplyCannotPublishPositionsOrLoseThePriorPoint() {
        for (local in listOf(true, false)) with(Phone()) {
            val prior = save()
            val earlier = line(0)
            disk.prune(1, start + day + day / 2)
            now += day
            commitFailure = local
            if (local) assertThrows(PhoneArchiveChanged::class.java) { save() }
            else {
                computer.onIndex = { if (it == "renamed") throw IOException("no receipt") }
                assertThrows(CloudFailure::class.java) { save() }
            }
            assertTrue(journal.receipts.keys.single().contains("-archive-publishing-"))
            assertEquals(earlier, line(0))
            assertThrows(CloudFailure::class.java) { play(earlier) }
            commitFailure = false
            computer.onIndex = {}
            now += 1
            val next = save()
            assertEquals(listOf(next, prior), list().points)
            assertArrayEquals(pcm(0, 601, 1901), play(line(0)))
            assertTrue(journal.receipts.isEmpty())
        }
    }

    @Test fun withdrawalDuringTheLastChunkAbortsBeforeRenameAndPermitsANewAttempt(): Unit = with(Phone()) {
        val prior = save()
        val before = line(1)
        computer.onIndex = { if (it == "chunk") epoch = marker("withdrawing") }
        assertThrows(PhoneArchiveChanged::class.java) { save() }
        assertEquals(listOf(prior), list().points)
        assertThrows(CloudFailure::class.java) { play(before) }
        computer.onIndex = {}
        val current = save()
        assertEquals(listOf(current), list().points)
        assertTrue(journal.receipts.isEmpty())
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
    }

    @Test fun losingTheWithdrawalReplyDoesNotResurrectTheOldGeneration(): Unit = with(Phone()) {
        save()
        val old = line(0)
        disk.prune(1, start + 3 * day)
        records.remove(roots[0])
        epoch = marker("withdrawn")
        computer.onIndex = { if (it == "renamed") throw IOException("reply lost") }
        assertEquals(CloudIssue.OFFLINE, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertTrue(list().points.isEmpty())
        computer.onIndex = {}
        val current = save()
        assertEquals(1, current.clips)
        assertEquals(listOf(current), list().points)
        assertThrows(CloudFailure::class.java) { play(old) }
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
    }

    @Test fun fullDiskSavingTheReceiptAfterRenameKeepsThePreparedWithdrawal(): Unit = with(Phone()) {
        save()
        val old = line(0)
        disk.prune(1, start + 3 * day)
        records.remove(roots[0])
        epoch = marker("withdrawn")
        computer.onIndex = { if (it == "renamed") throw DeviceStatus(507, "backup.transfer") }
        assertEquals(CloudIssue.FULL, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertTrue(journal.receipts.isNotEmpty())
        assertTrue(list().points.isEmpty())
        computer.onIndex = {}
        val current = save()
        assertEquals(1, current.clips)
        assertEquals(listOf(current), list().points)
        assertTrue(journal.receipts.isEmpty())
        assertThrows(CloudFailure::class.java) { play(old) }
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
    }

    @Test fun staleConflictingOrMissingHeadsNeverBecomeANewDirectory(): Unit = with(Phone()) {
        val first = save()
        val index = computer.index
        val old = computer.objects.getValue(index)
        now += day
        val second = save()
        val latest = computer.objects.getValue(index)
        assertNotEquals(first.time, second.time)
        computer.objects[index] = old
        assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertThrows(CloudFailure::class.java) { play(line(0)) }
        computer.objects.remove(index)
        assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { save() }.issue)
        computer.objects[index] = latest
        computer.onIndex = { if (it == "finish") throw DeviceStatus(409, "backup.transfer") }
        assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertTrue(journal.receipts.isEmpty())
        assertArrayEquals(latest, computer.objects[index])
        computer.onIndex = {}
        assertEquals(second, save())
    }

    @Test fun aLocalOrRemoteWithdrawalDuringFetchCannotReachThePlayer(): Unit = with(Phone()) {
        save()
        val target = line(0)
        computer.onRead = { if ("-pcm-" in it) denied += roots[0] }
        assertThrows(CloudFailure::class.java) { play(target) }
        denied.clear()
        computer.onRead = { if ("-pcm-" in it) computer.available = false }
        assertEquals(CloudIssue.ACCESS, assertThrows(CloudFailure::class.java) { play(target) }.issue)
        computer.available = true
        computer.onRead = { if ("-pcm-" in it) throw IOException("offline") }
        assertEquals(CloudIssue.OFFLINE, assertThrows(CloudFailure::class.java) { play(target) }.issue)
        computer.onRead = {}
        assertArrayEquals(pcm(0, 601, 1901), play(target))
        plan = plan.copy(state = ArchiveState.STOPPED)
        assertThrows(CloudFailure::class.java) { play(target) }
    }

    @Test fun localOnlyAndImportedRecordingsDoNotGainAnArchiveGrant(): Unit = with(Phone()) {
        disk.save(disk.clip(clips[0])!!.put(PLAYBACK_ONLY, true))
        disk.save(disk.clip(clips[1])!!.put("origin", "import"))
        val point = save()
        assertEquals(0, point.clips)
        assertTrue(receipts.isEmpty())
        assertTrue(computer.objects.keys.none { "-pcm-" in it })
    }

    @Test fun optedOutByDefaultAndAccessLossNeedsFreshConsent(): Unit = with(Phone()) {
        assertFalse(DriveArchivePlan().enabled)
        assertFalse(DriveArchivePlan().due(now))
        assertFalse(DriveArchivePlan().readable)
        assertTrue(plan.due(now))
        save()
        val written = DriveArchivePlan.read(JSONObject(plan.json().toString()))
        assertEquals(ArchiveState.WRITTEN, written.state)
        assertEquals(plan, written)
        assertFalse(plan.due(now + 1000))
        assertTrue(plan.due(now + day))
        val deniedPlan = plan.failed(CloudFailure(CloudIssue.ACCESS), now)
        assertFalse(deniedPlan.enabled)
        assertFalse(deniedPlan.readable)
        assertFalse(deniedPlan.due(now + 100 * day))
        val full = plan.failed(CloudFailure(CloudIssue.FULL), now)
        assertEquals(ArchiveState.FULL, full.state)
        assertEquals(written.digest, full.digest)
        assertTrue(full.readable)
        val offline = plan.failed(MacUnavailable(false), now)
        assertEquals(ArchiveState.WAITING, offline.state)
        assertFalse(offline.due(now + 1000))
        assertTrue(offline.due(now + 300_000))
        assertEquals(written.last, offline.last)
    }

    @Test fun confirmedPcmDamageAndAGenericConflictHaveDifferentOutcomes(): Unit = with(Phone()) {
        save()
        val old = line(0)
        val bad = computer.objects.keys.single { it.endsWith(old.first.id) }
        disk.prune(1, start + 3 * day)
        epoch = marker("unrelated withdrawal")
        computer.onRead = { if (it == bad) throw DeviceStatus(409, "backup.transfer") }
        assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertTrue(list().points.isEmpty())
        computer.onRead = { if (it == bad) throw DeviceStatus(422, "backup.transfer") }
        val current = save()
        assertEquals(1, current.clips)
        assertEquals(1, DriveArchivePlan.read(plan.json()).carried)
        assertThrows(CloudFailure::class.java) { play(old) }
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
    }

    @Test fun corruptOldPcmIsIsolatedButADisconnectStopsTheWholeRotation(): Unit = with(Phone()) {
        save()
        val older = line(0)
        val unaffected = line(1)
        val bad = computer.objects.keys.single { it.endsWith(older.first.id) }
        disk.prune(1, start + 3 * day)
        computer.objects.getValue(bad)[7]++
        computer.onRead = { if (it.endsWith(unaffected.first.id)) throw IOException("offline") }
        epoch = marker("tombstone")
        assertEquals(CloudIssue.OFFLINE, assertThrows(CloudFailure::class.java) { save() }.issue)
        assertTrue(list().points.isEmpty())
        computer.onRead = {}
        val current = save()
        assertEquals(1, current.clips)
        assertEquals(1, DriveArchivePlan.read(plan.json()).carried)
        assertThrows(CloudFailure::class.java) { play(older) }
        assertTrue(roots[0] !in receipts)
        assertArrayEquals(pcm(1, 601, 1901), play(line(1)))
        assertEquals("2026-12-12", inspect(current).days.single().date.toString())
    }

    @Test fun aPrivateCorrectionFromOutsideTheExportCannotTurnItsOriginalPublicOnRestore(): Unit = with(Phone()) {
        val record = records.getValue(roots[0])
        val row = PhoneExportRow(record, false, false, true)
        val guarded = row.forEncryptedBackup()
        assertEquals("normal", row.record.getString("sensitivity"))
        assertEquals("private", guarded.record.getString("sensitivity"))
        assertFalse(guarded.visible(device, false))
        assertTrue(guarded.visible(device, true))
        assertThrows(CloudFailure::class.java) {
            PhoneLineAccess(guarded.record, epoch, "b".repeat(64), SealedPhoneLines(roots[0], "", byteArrayOf()), true)
        }
    }

    @Test fun archiveAndDailyReceiptsCannotBeInterchanged(): Unit = with(Phone()) {
        save()
        val selected = list()
        assertThrows(CloudFailure::class.java) {
            PhoneBackup(computer.storage(), key).use { it.checkPoint(selected.points.first()) { epoch } }
        }
        val original = access(0)
        assertThrows(CloudFailure::class.java) {
            PhoneBackup(null, key).use {
                it.localLines(PhoneLineAccess(original.record, original.epoch, original.catalog, original.receipt))
            }
        }
        val daily = linkedMapOf<String, ByteArray>()
        PhoneBackup(null, key).use { it.writeDocument(epoch, { out -> out.write(12) }, { emptyList() }) { name, bytes ->
            daily[name] = bytes
        } }
        computer.objects.putAll(daily)
        assertThrows(CloudFailure::class.java) { list() }
        assertThrows(CloudFailure::class.java) { save() }
    }

    @Test fun changedDirectoryAfterVerificationStopsBothExportAndPlayback(): Unit = with(Phone()) {
        val first = save()
        val point = inspect(first)
        val then = computer.objects.getValue(computer.index)
        now += 1
        save()
        val live = line(0)
        val index = computer.index
        computer.onRead = { if ("-pcm-" in it) computer.objects[index] = then }
        assertThrows(CloudFailure::class.java) { play(live) }
        assertThrows(CloudFailure::class.java) { export(point, point.days.first()) }
        assertThrows(CloudFailure::class.java) {
            PhoneBackup(computer.storage(), key, directory = ArchiveIndex()).use {
                it.archiveSelection { marker("different") }
            }
        }
    }

    @Test fun aNewPhoneWithKnownRestrictionsCannotOpenOrExportAnUnrelatedFolder(): Unit = with(Phone()) {
        val point = save()
        val directory = list()
        val verified = inspect(point, directory)
        val foreignWithdrawal = marker("forgotten", owner = "new-phone")
        val foreignPrivacy = marker(privacy = "not-for-sharing", owner = "new-phone")
        for (local in listOf(foreignWithdrawal, foreignPrivacy, marker("forgotten"), marker(privacy = "private"), "old")) {
            var opened = false
            PhoneBackup(computer.storage(), key, directory = ArchiveIndex(directory.digest)).use { reader ->
                assertEquals(CloudIssue.CHANGED, assertThrows(CloudFailure::class.java) {
                    reader.archiveSelection { local }
                }.issue)
                assertThrows(CloudFailure::class.java) {
                    reader.exportAudio(temp.root, point, { local }, verified.days.first()) {
                        opened = true
                        ByteArrayOutputStream()
                    }
                }
            }
            assertFalse(opened)
        }
        assertTrue(archiveAllowsHistory(marker(privacy = "not-for-sharing"), foreignPrivacy))
        assertFalse(archiveAllowsHistory(marker("forgotten"), foreignWithdrawal))
    }
}
