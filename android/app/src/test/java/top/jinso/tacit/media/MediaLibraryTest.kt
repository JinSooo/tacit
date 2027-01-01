package top.jinso.tacit.media

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZonedDateTime
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.AEADBadTagException
import javax.crypto.spec.SecretKeySpec

class MediaLibraryTest {
    @Test fun backdatingUsesLocalTimeAndRejectsFutureTimesAndSkippedHours() {
        val fall = ZonedDateTime.parse("2026-11-01T01:45-05:00[America/New_York]")
        val form = ImportForm(emptyList(), occurredAt = fall)
        val now = fall.toInstant().toEpochMilli()
        val earlier = form.selectTime(fall.toLocalDateTime().minusMinutes(15))
        assertEquals(now - 900_000, earlier.newBatch(now)?.savedAt)
        assertNull(form.selectTime(fall.toLocalDateTime().plusMinutes(5)).newBatch(now))
        val gap = form.selectTime(LocalDateTime.parse("2026-03-08T02:30"))
        assertNull(gap.newBatch(now))
        val day = gap.selectTime(LocalDateTime.parse("2026-03-08T00:15"))
        val entry = requireNotNull(day.newBatch(now))
        assertEquals(Instant.parse("2026-03-08T05:15:00Z").toEpochMilli(), entry.savedAt)
        val saved = library().save(entry, 0, input, bytes.inputStream()) as SaveMedia.Saved
        assertEquals(saved.item.batch.savedAt, library().load().single().batch.savedAt)
    }
    @get:Rule val folder = TemporaryFolder()
    private val key = SecretKeySpec(ByteArray(32) { it.toByte() }, "AES")
    private fun library() = MediaLibrary(folder.root, { key }, {})
    private val batch = MediaBatch("展厅入口", "第二版演示", true)
    private val input = MediaSelection("walkthrough.MP4", "video/*")
    private val bytes = ByteArray(600_000) { (it % 251).toByte() }.apply {
        "ftypisom".toByteArray().copyInto(this, 4)
        "private footage".toByteArray().copyInto(this, 5000)
    }
    private fun MediaLibrary.add() = (save(batch, 0, input, bytes.inputStream()) as SaveMedia.Saved).item
    private val example by lazy { JSONObject(File("../../schema/fixtures/media-import.json").readText()) }

    private fun retryCue(kind: CueKind): MediaCue {
        val row = example.getJSONObject("partial_retry").getJSONObject(kind.name.lowercase())
        return MediaCue(kind, row.getLong("at_ms"), row.getString("text"))
    }

    @Test fun importedFilesMatchTheSharedContract() {
        assertEquals(example.getLong("max_bytes"), MAX_MEDIA_BYTES)
        val words = example.getJSONArray("shared_words")
        for (i in 0 until words.length()) {
            val row = words.getJSONObject(i)
            val image = MediaCue(CueKind.OCR, 0, row.getString("picture"))
            val voice = MediaCue(CueKind.SPEECH, row.getLong("at_ms"), row.getString("speech"))
            val frames = if (row.has("repeat_ms")) listOf(image, image.copy(atMs = row.getLong("repeat_ms"))) else listOf(image)
            val matches = if (row.optBoolean("linked")) sharedWords(frames, listOf(voice.text))
                else sharedWords(frames + voice)
            assertEquals(if (row.isNull("match")) null else row.getString("match"), matches.firstOrNull()?.phrase)
            matches.firstOrNull()?.let {
                assertEquals(row.optLong("repeat_ms"), it.frameAtMs)
                assertEquals(it.frameAtMs, frames[it.frame].atMs)
            }
        }
        val sampling = example.getJSONArray("video_sampling")
        for (i in 0 until sampling.length()) {
            val row = sampling.getJSONObject(i)
            assertEquals(row.getLong("interval_ms"), sampleIntervalMs(row.getLong("duration_ms")))
        }
        assertEquals(MEDIA_SOURCE, example.getString("source"))
        val extensions = example.getJSONObject("extensions")
        for (kind in MediaKind.entries) {
            val names = extensions.getJSONArray(kind.name.lowercase())
            assertEquals(kind.extensions.keys, List(names.length()) { names.getString(it) }.toSet())
        }
        val states = example.getJSONArray("states")
        assertEquals(MediaState.entries.size, states.length())
        for (index in 0 until states.length()) {
            val row = states.getJSONObject(index)
            val state = MediaState.valueOf(row.getString("state").uppercase())
            assertEquals(row.getBoolean("saved"), state.saved)
            assertEquals(row.getBoolean("retry"), state.retry)
        }
        val info = example.getJSONObject("info").getJSONArray("items").getJSONObject(0)
        val metadata = example.getJSONObject("metadata")
        info.keys().forEach { metadata.put(it, info.get(it)) }
        val item = MediaItem.read(metadata.put("source", MEDIA_SOURCE).put("saved_at", 1000).put("order", 0))
        assertEquals("展厅入口", item.heading)
        assertEquals("第二版演示", item.batch.body)
        assertFalse(item.batch.private)
        assertEquals(MediaKind.VIDEO, item.kind)
        assertEquals(MediaState.READY, item.state)
        assertEquals(3_400L, item.cues.first().atMs)
        assertEquals(CueKind.OCR, item.cues.last().kind)
        assertEquals(item, MediaItem.read(item.json()))
    }

    @Test fun repeatedFramesKeepOnlyOneCopyOfTheTextButMatchAtTheObservedTimeAfterReopening() {
        val samples = example.getJSONArray("frame_observations")
        for (i in 0 until samples.length()) {
            val sample = samples.getJSONObject(i)
            val frames = sample.getJSONArray("frames")
            val movie = FrameText()
            val lines = linkedSetOf<String>()
            for (j in 0 until frames.length()) {
                val frame = frames.getJSONArray(j)
                val text = frame.getString(1)
                lines += text
                movie.append(frame.getLong(0), text, true)
            }
            val voice = MediaCue(CueKind.SPEECH, sample.getLong("at_ms"), sample.getString("speech"))
            val dir = folder.newFolder()
            val files = MediaLibrary(dir, { key }, {})
            val item = files.add()
            assertTrue(files.finish(item, MediaAnalysis(cues = movie.cues + voice)))
            val cues = MediaLibrary(dir, { key }, {}).load().single().cues
            assertEquals(lines.toList(), cues.filter { it.kind == CueKind.OCR }.map { it.text })
            val matches = sharedWords(cues)
            if (sample.isNull("frame_at_ms")) assertTrue("case $i", matches.isEmpty())
            else {
                val match = matches.singleOrNull()
                assertEquals("case $i", sample.getLong("frame_at_ms"), match?.frameAtMs)
                assertEquals(voice, cues[matches.single().speech])
            }
        }
    }

    @Test fun laterFramesOnlyRepeatTheLinesTheyActuallyContain() {
        val movie = FrameText()
        movie.append(0, "琥珀展台\n蓝色天幕", true)
        movie.append(40_000, "蓝色天幕\n蓝色天幕", true)
        val voice = MediaCue(CueKind.SPEECH, 40_500, "请看琥珀展台和蓝色天幕")
        val cues = movie.cues + voice
        assertEquals(listOf("蓝色天幕"), sharedWords(cues).map { it.phrase })
        assertEquals("琥珀展台\n蓝色天幕", movie.cues.single().text)
    }

    @Test fun equallyCloseObservationsOnDifferentLinesUseTheEarlierTimeEvenWhenItsCueIsLater() {
        val movie = FrameText()
        movie.append(0, "琥珀展台入口", true)
        movie.append(19_000, "琥珀展台出口", true)
        movie.append(21_000, "琥珀展台入口", true)
        val speech = MediaCue(CueKind.SPEECH, 20_000, "请看琥珀展台")
        val cues = movie.cues + speech
        assertEquals(SharedWords("琥珀展台", 1, 2, 19_000), sharedWords(cues).single())
        assertEquals(SharedWords("琥珀展台", 0, 0, 0), sharedWords(cues, listOf(speech.text)).single())
    }

    @Test fun alternatingVideoFailuresKeepBothTracksUntilACompleteRetryReplacesThem() {
        val ocr = retryCue(CueKind.OCR)
        val speech = retryCue(CueKind.SPEECH)
        val files = library()
        val first = files.add()
        assertTrue(files.finish(first, MediaAnalysis(50_000, listOf(ocr), MediaFailure.MODEL)))
        val next = library()
        val second = next.retry(first.id)!!
        assertTrue(next.finish(second, MediaAnalysis(cues = listOf(speech), failure = MediaFailure.DECODE)))
        val failed = library().load().single()
        assertEquals(listOf(ocr, speech), failed.cues)
        assertEquals(50_000L, failed.durationMs)
        assertEquals(MediaFailure.DECODE, failed.failure)
        assertEquals(MediaState.FAILED, failed.state)
        val third = next.retry(first.id)!!
        val updated = ocr.copy(atMs = 4_000, text = "东门布景图")
        assertTrue(next.finish(third, MediaAnalysis(cues = listOf(updated), failure = MediaFailure.MODEL)))
        assertEquals(listOf(speech, updated), library().load().single().cues)
        val last = next.retry(first.id)!!
        assertFalse(next.finish(second, MediaAnalysis()))
        assertTrue(next.finish(last, MediaAnalysis(60_000, listOf(speech, ocr))))
        assertNull(next.retry(first.id))
        val ready = library().load().single()
        assertEquals(MediaState.READY, ready.state)
        assertNull(ready.failure)
        assertEquals(60_000L, ready.durationMs)
        assertEquals(listOf(ocr, speech), ready.cues)
    }

    @Test fun anAudioFirstRetryCannotLoseSpeechOrResurrectADeletedVideo() {
        val speech = retryCue(CueKind.SPEECH)
        val picture = retryCue(CueKind.OCR)
        val movie = FrameText().apply { append(picture.atMs, picture.text, true) }
        val files = library()
        val first = files.add()
        assertTrue(files.finish(first, MediaAnalysis(cues = listOf(speech), failure = MediaFailure.DECODE)))
        assertTrue(files.finish(files.retry(first.id)!!, MediaAnalysis(cues = movie.cues, failure = MediaFailure.MODEL)))
        assertEquals(movie.cues + speech, library().load().single().cues)
        val pending = files.retry(first.id)!!
        files.delete(first.id)
        assertFalse(files.finish(pending, MediaAnalysis(cues = movie.cues + speech)))
        assertTrue(library().load().isEmpty())
        assertEquals(SaveMedia.Deleted, library().save(batch, 0, input, bytes.inputStream()))
    }

    @Test fun aDecoderStoppingMidwayThroughTheMovieDoesNotReplaceCompleteFramesWithAPrefix() {
        val movie = FrameText().apply {
            append(0, "琥珀展台", true)
            append(42_000, "蓝色天幕", true)
        }
        val speech = MediaCue(CueKind.SPEECH, 3_000, "请看琥珀展台")
        val files = library()
        val first = files.add()
        assertTrue(files.finish(first, combineMediaAnalysis(
            MediaAnalysis(failure = MediaFailure.MODEL), MediaAnalysis(cues = movie.cues))))
        val retry = files.retry(first.id)!!
        assertTrue(files.finish(retry, combineMediaAnalysis(MediaAnalysis(cues = listOf(speech)),
            MediaAnalysis(cues = movie.cues.take(1), failure = MediaFailure.MEMORY))))
        val partial = library().load().single()
        assertEquals(MediaFailure.MEMORY, partial.failure)
        assertEquals(listOf(movie.cues.first(), speech, movie.cues.last()), partial.cues)
        assertTrue(files.finish(files.retry(first.id)!!, combineMediaAnalysis(MediaAnalysis(), MediaAnalysis())))
        val ready = library().load().single()
        assertEquals(MediaState.READY, ready.state)
        assertTrue(ready.cues.isEmpty())
    }

    @Test fun aPrivateOriginalCanBeReopenedAndSoughtAcrossBlockBoundaries() {
        val files = library()
        val item = files.add()
        assertEquals(item, library().load().single())
        assertTrue(item.batch.private)
        assertEquals(600_000L, item.size)
        assertEquals("video/mp4", item.mime)
        for (file in folder.root.listFiles()!!) {
            val text = file.readBytes().decodeToString()
            assertFalse(text.contains("private footage"))
            assertFalse(text.contains(batch.title))
            assertFalse(file.name.contains("walkthrough"))
        }
        library().open(item.id).use { data ->
            val target = ByteArray(64)
            for (at in listOf(599_991, 262_140, 524_287, 0)) {
                val n = data.readAt(at.toLong(), target, 2, 56)
                assertEquals(minOf(56, bytes.size - at), n)
                assertArrayEquals(bytes.copyOfRange(at, at + n), target.copyOfRange(2, 2 + n))
            }
            assertEquals(-1, data.readAt(data.size, target, 0, 1))
            assertArrayEquals(bytes, data.stream().readBytes())
        }
    }

    @Test fun videoShowsEachNewLineAtItsFirstAppearanceAndImagesRetainTheirLayout() {
        val movie = FrameText()
        movie.append(0, "入口方案\n北门", true)
        movie.append(2000, "入口 方案\n北门\n琥珀展台", true)
        movie.append(4000, "北门", true)
        assertEquals(listOf(
            MediaCue(CueKind.OCR, 0, "入口方案\n北门", lineTimesMs = listOf(listOf(0, 2000), listOf(0, 2000, 4000))),
            MediaCue(CueKind.OCR, 2000, "琥珀展台"),
        ), movie.cues)
        val picture = FrameText()
        picture.append(0, "图例\n图例", false)
        assertEquals("图例\n图例", picture.cues.single().text)
    }

    @Test fun anExistingCopyCanBeLinkedToSeveralRecordsWithoutReplacingItsNote() {
        val files = library()
        val item = files.add()
        for (id in listOf("first", "second", "first")) {
            val updated = files.save(batch.copy(body = "other", attachments = setOf(id)), 0, input, bytes.inputStream()) as SaveMedia.Saved
            assertTrue(updated.duplicate)
            assertEquals(item.id, updated.item.id)
        }
        val current = library().load().single()
        assertEquals(setOf("first", "second"), current.batch.attachments)
        assertEquals(batch.body, current.batch.body)
        assertEquals(1, folder.root.listFiles()!!.count { it.extension == "blob" })
    }

    @Test fun sharingAndDeletionDoNotRevealCopiesInAnotherPrivacyDomain() {
        val files = library()
        val item = files.add()
        val again = files.save(batch, 0, input.copy(name = "other.mp4"), bytes.inputStream())
        assertEquals(SaveMedia.Saved(item, duplicate = true), again)
        val normal = MediaBatch("", "", false)
        val visible = files.save(normal, 0, input, bytes.inputStream()) as SaveMedia.Saved
        assertFalse(visible.duplicate)
        assertNotEquals(item.id, visible.item.id)
        assertEquals(2, library().load().size)
        files.delete(item.id)
        assertEquals(SaveMedia.Deleted, library().save(batch, 0, input, bytes.inputStream()))
        assertEquals(listOf(visible.item), library().load())
        assertEquals(SaveMedia.Saved(visible.item, true), library().save(normal, 0, input, bytes.inputStream()))
    }

    @Test fun missingNamesAndOldSaveDatesStillLeaveAReadableOriginal() {
        val files = library()
        val old = MediaBatch("", "", false, savedAt = 1L)
        val unnamed = MediaSelection("", "application/octet-stream")
        val item = (files.save(old, 0, unnamed, bytes.inputStream()) as SaveMedia.Saved).item
        assertEquals("media.mp4", item.heading)
        assertEquals(old, item.batch)
        val duplicate = files.save(old, 0, input, bytes.inputStream()) as SaveMedia.Saved
        assertTrue(duplicate.duplicate)
        assertFalse(duplicate.item.batch.private)
        library().open(item.id).use { assertArrayEquals(bytes, it.stream().readBytes()) }
    }

    @Test fun sniffContainersEvenWhenTheProviderOnlySuppliesABinaryType() {
        val samples = mapOf(
            "jpg" to "\u00ff\u00d8\u00ff", "png" to "\u0089PNG\r\n\u001a\n", "webp" to "RIFF....WEBP",
            "heic" to "....ftypheic", "heif" to "....ftypmif1",
            "wav" to "RIFF....WAVE", "m4a" to "....ftypM4A ", "mp3" to "ID3", "aac" to "\u00ff\u00f1",
            "flac" to "fLaC", "ogg" to "OggS", "opus" to "OggS", "mp4" to "....ftypisom",
            "mov" to "....ftypqt  ", "m4v" to "....ftypM4V ", "webm" to "\u001aE\u00df\u00a3",
        )
        for ((extension, prefix) in samples) {
            val selection = MediaSelection("example.$extension", "application/octet-stream")
            val header = prefix.padEnd(24, '\u0000').toByteArray(Charsets.ISO_8859_1)
            val expected = checkNotNull(selection.kind)
            assertEquals(extension, expected to expected.extensions.getValue(extension), mediaType(selection, header, header.size))
        }
        for (text in listOf("PK\u0003\u0004....archive", "....ftypavif", "GIF89a..........", "ID3")) {
            assertThrows(UnsupportedMedia::class.java) { mediaType(input, text.toByteArray(), text.length) }
        }
    }

    @Test fun simultaneousSharesConvergeEvenBeforeEitherOneHasCommitted() {
        val files = library()
        val barrier = CyclicBarrier(2)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val copies = List(2) {
                pool.submit<SaveMedia.Saved> {
                    var first = true
                    files.save(batch.copy(groupId = "batch-$it"), 0, input, bytes.inputStream()) {
                        if (first) barrier.await(8, TimeUnit.SECONDS)
                        first = false
                    } as SaveMedia.Saved
                }
            }.map { it.get(15, TimeUnit.SECONDS) }
            assertEquals(1, copies.count { it.duplicate })
            assertEquals(copies.first().item, library().load().single())
        } finally { pool.shutdownNow() }
    }

    @Test fun unsupportedAndInterruptedInputsDoNotLeakStagingFilesOrBlockOtherItems() {
        val files = library()
        assertThrows(UnsupportedMedia::class.java) {
            files.save(batch, 0, input, "not an mp4 file".byteInputStream())
        }
        assertThrows(IOException::class.java) {
            files.save(batch, 1, input.copy(size = 800_000), bytes.inputStream())
        }
        var calls = 0
        assertThrows(IOException::class.java) {
            files.save(batch, 2, input, bytes.inputStream()) { if (++calls > 1) throw IOException() }
        }
        assertTrue(folder.root.listFiles()!!.isEmpty())
        assertEquals(1, (files.save(batch, 1, input, bytes.inputStream()) as SaveMedia.Saved).item.order)
    }

    @Test fun authenticationFailureDoesNotSilentlyReplaceFilesOrResetTheIndex() {
        val files = library()
        val item = files.add()
        val file = File(folder.root, "${item.id}.blob")
        RandomAccessFile(file, "rw").use { it.seek(29); val v = it.read(); it.seek(29); it.write(v xor 1) }
        files.open(item.id).use { reader ->
            assertThrows(AEADBadTagException::class.java) { reader.readAt(0, ByteArray(1), 0, 1) }
        }
        assertThrows(AEADBadTagException::class.java) {
            MediaLibrary(folder.root, { SecretKeySpec(ByteArray(32), "AES") }, {}).load()
        }
        assertTrue(file.exists())
        assertEquals(item, library().load().single())
    }

    @Test fun retryAndDeletionFenceOldWorkersAndOpenPlayers() {
        val files = library()
        val first = files.add()
        assertTrue(files.finish(first, MediaAnalysis(failure = MediaFailure.MODEL)))
        val reopened = library()
        assertTrue(reopened.load().single().state.retry)
        val next = checkNotNull(reopened.retry(first.id))
        assertNull(reopened.retry(first.id))
        assertFalse(reopened.finish(first, MediaAnalysis()))
        val cue = MediaCue(CueKind.SPEECH, 900, "展厅西门")
        val source = File(folder.root, "outside.mp4").apply { writeBytes(bytes) }
        reopened.open(first.id).use { reader ->
            reader.readAt(0, ByteArray(1), 0, 1)
            reopened.delete(first.id)
            assertThrows(IOException::class.java) { reader.readAt(0, ByteArray(1), 0, 1) }
        }
        reopened.delete(first.id)
        assertFalse(reopened.finish(next, MediaAnalysis(cues = listOf(cue))))
        val after = library()
        assertTrue(after.load().isEmpty())
        assertEquals(SaveMedia.Deleted, after.save(batch, 0, input, source.inputStream().use { it.readBytes() }.inputStream()))
        assertArrayEquals(bytes, source.readBytes())
        assertFalse(File(folder.root, "${first.id}.blob").exists())
        assertThrows(IllegalStateException::class.java) { after.open(first.id) }
    }

    @Test fun crashAfterDeletionOrBeforePublicationOnlyReclaimsOwnedOrphans() {
        val files = library()
        val item = files.add()
        val blob = File(folder.root, "${item.id}.blob")
        val old = blob.readBytes()
        files.delete(item.id)
        blob.writeBytes(old)
        val partial = File(folder.root, "${item.id}.part").apply { writeBytes(old) }
        val copy = File(folder.root, "${item.id}.copy").apply { writeBytes(old) }
        val unknown = File(folder.root, "other.blob").apply { writeText("other") }
        assertTrue(library().load().isEmpty())
        assertFalse(partial.exists())
        assertFalse(copy.exists())
        assertFalse(blob.exists())
        assertTrue(unknown.exists())
    }

    @Test fun failedDeletionBarrierCanBeRetriedWithoutRestartingTheApp() {
        var failSync = false
        val files = MediaLibrary(folder.root, { key }, { if (failSync) throw IOException() })
        val item = files.add()
        val blob = File(folder.root, "${item.id}.blob")
        failSync = true
        assertThrows(IOException::class.java) { files.delete(item.id) }
        assertTrue(files.items.value!!.isEmpty())
        assertTrue(blob.exists())
        assertFalse(files.finish(item, MediaAnalysis()))
        failSync = false
        files.retryCleanup()
        assertFalse(blob.exists())
        assertEquals(SaveMedia.Deleted, files.save(batch, 0, input, bytes.inputStream()))
        assertTrue(library().load().isEmpty())
    }

    @Test fun lateSaveThatStartedBeforeDeletionCannotRestoreTheRemovedImport() {
        val files = library()
        val item = files.add()
        var removed = false
        val late = files.save(batch.copy(title = "第二份"), 1, input, bytes.inputStream()) {
            if (!removed) files.delete(item.id)
            removed = true
        }
        assertEquals(SaveMedia.Deleted, late)
        assertTrue(library().load().isEmpty())
        assertEquals(listOf("entry"), folder.root.listFiles()!!.map { it.extension })
    }

    @Test fun cancellingTheLastReadDoesNotCommitAPartialCopy() {
        val files = library()
        val data = bytes.inputStream()
        assertThrows(java.util.concurrent.CancellationException::class.java) {
            files.save(batch, 0, input, data) {
                if (data.available() == 0) throw java.util.concurrent.CancellationException()
            }
        }
        assertTrue(files.items.value!!.isEmpty())
        assertTrue(folder.root.listFiles()!!.isEmpty())
    }

    @Test fun maskBlocksAcrossFieldsAndFramesAndKeepUsefulResultsOnFailedRetry() {
        val sample = "SyntheticTestValue123456789"
        val start = "-----BEGIN PRIVATE KEY-----"
        val end = "-----END PRIVATE KEY-----"
        val files = library()
        val item = (files.save(batch.copy(title = start, body = "$sample\n$end\n北门"), 0,
            input, bytes.inputStream()) as SaveMedia.Saved).item
        val frames = FrameText()
        frames.append(0, start, true)
        frames.append(1000, sample, true)
        frames.append(2000, "$end\n展厅", true)
        assertTrue(files.finish(item, MediaAnalysis(4_000, frames.cues, MediaFailure.MODEL)))
        val pending = files.retry(item.id)!!
        assertTrue(files.finish(pending, MediaAnalysis(failure = MediaFailure.DECODE)))
        val stored = library().load().single()
        assertFalse(stored.json().toString().contains(sample))
        assertTrue(stored.batch.body.contains("北门"))
        assertEquals(4_000L, stored.durationMs)
        assertTrue(stored.cues.last().text.contains("展厅"))
    }

    @Test fun redactionCoversLabelsAndExtractedTextWithoutChangingTheOriginal() {
        val sample = "sk-" + "example0123456789example"
        val files = library()
        val item = (files.save(batch.copy(title = sample, body = sample), 0,
            input.copy(name = "$sample.mp4"), bytes.inputStream()) as SaveMedia.Saved).item
        files.finish(item, MediaAnalysis(4_000, listOf(MediaCue(CueKind.SPEECH, 900, "门票 $sample"))))
        val stored = library().load().single()
        assertFalse(stored.json().toString().contains(sample))
        assertEquals("门票 [已脱敏]", stored.cues.single().text)
        files.open(item.id).use { assertArrayEquals(bytes, it.stream().readBytes()) }
    }
}
