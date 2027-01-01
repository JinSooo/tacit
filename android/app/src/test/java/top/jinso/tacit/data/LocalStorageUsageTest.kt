package top.jinso.tacit.data

import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.file.Files
import java.nio.file.Path
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.audio.PreciseModelFiles
import top.jinso.tacit.audio.TranscriptionSettings
import top.jinso.tacit.i18n.fixture

class LocalStorageUsageTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun classifiesEverySharedAndPhonePathFromTheDataRoot() = runBlocking {
        val cases = JSONObject(fixture("schema/fixtures/local-storage-usage.json").readText())
        val root = temp.newFolder()
        val allocations = mutableMapOf<Path, FileAllocation>()
        val expected = mutableMapOf<LocalStorageKind, Long>()
        // The desktop model and screenshot directories do not apply to the phone.
        for (group in listOf("common", "android")) {
            val rows = cases.getJSONArray(group)
            for (index in 0 until rows.length()) {
                val row = rows.getJSONArray(index)
                val file = root.resolve(row.getString(0))
                requireNotNull(file.parentFile).mkdirs()
                assertTrue(file.createNewFile())
                // Unique block counts let the totals identify every path even if two labels get swapped.
                val blocks = 1L shl allocations.size
                allocations[file.toPath()] = FileAllocation(blocks)
                val kind = LocalStorageKind.valueOf(row.getString(1).uppercase())
                expected[kind] = (expected[kind] ?: 0) + blocks * 512
            }
        }
        val usage = localStorageUsage(root, allocations::getValue)
        assertEquals(expected, usage.breakdown)
        assertEquals(expected.values.sum(), usage.bytes)
    }

    // Host JVMs have no android.system.Os. Use the host's actual allocation and inode metadata.
    private fun hostAllocation(path: Path): FileAllocation {
        val script = "import os,sys; s=os.lstat(sys.argv[1]); print(s.st_blocks, s.st_dev, s.st_ino, s.st_nlink)"
        val process = ProcessBuilder("python3", "-c", script, path.toString()).redirectErrorStream(true).start()
        val result = process.inputStream.bufferedReader().use { it.readText().trim() }
        check(process.waitFor() == 0) { result }
        val (blocks, device, inode, links) = result.split(" ").map(String::toLong)
        return FileAllocation(blocks, if (links > 1) device to inode else null)
    }

    @Test fun countsAllocatedBlocksOnceAndNeverFollowsLinksOutsideTheRoot() = runBlocking {
        val root = temp.newFolder()
        val outside = temp.newFolder().resolve("foreign").apply { writeText("unrelated") }
        val audio = root.resolve("audio").apply { mkdir() }.resolve("recording")
        RandomAccessFile(audio, "rw").use { it.seek(32L * 1024 * 1024); it.write(1) }
        Files.createLink(root.resolve("alias").toPath(), audio.toPath())
        Files.createSymbolicLink(root.resolve("linked-file").toPath(), outside.toPath())
        Files.createSymbolicLink(root.resolve("linked-dir").toPath(), outside.toPath().parent)
        Files.createSymbolicLink(root.resolve("broken").toPath(), root.resolve("missing").toPath())
        val expected = hostAllocation(audio.toPath()).blocks * 512L
        assertTrue(expected in 1 until audio.length())
        val usage = localStorageUsage(root, ::hostAllocation)
        assertEquals(mapOf(LocalStorageKind.AUDIO to expected), usage.breakdown)
        assertEquals(expected, usage.bytes)
        assertEquals("unrelated", outside.readText())
    }

    @Test fun equalInodesOnDifferentDevicesAreDifferentAllocations() = runBlocking {
        val root = temp.newFolder()
        root.resolve("history.db").createNewFile()
        root.resolve("another").createNewFile()
        val usage = localStorageUsage(root) { file ->
            val device = if (file.fileName.toString() == "history.db") 1L else 2L
            FileAllocation(8, device to 42L)
        }
        assertEquals(8_192L, usage.bytes)
        assertEquals(listOf(LocalStorageKind.HISTORY, LocalStorageKind.OTHER), usage.breakdown.keys.toList())
    }

    @Test fun theExistingModelPreviewStillControlsReleaseAndRescanningShowsWhatRemains() = runBlocking {
        val root = temp.newFolder()
        val dir = root.resolve("qwen3-asr-0.6b").apply { mkdir() }
        dir.resolve("merges.txt").writeText("fixture")
        val keep = dir.resolve("other").apply { writeText("keep") }
        val files = PreciseModelFiles(dir)
        val fast = TranscriptionSettings()
        val before = localStorageUsage(root, ::hostAllocation)
        val preview = checkNotNull(files.preview(fast))
        assertTrue(preview.bytes < before.bytes)
        assertNull(files.preview(TranscriptionSettings(quality = "precise")))
        assertEquals(ReclaimedSpace(preview.bytes), files.release(preview, fast))
        val after = localStorageUsage(root, ::hostAllocation)
        assertTrue(after.bytes in 1 until before.bytes)
        assertEquals(hostAllocation(keep.toPath()).blocks * 512, after.bytes)
        assertEquals("keep", keep.readText())
    }

    @Test fun distinguishesEmptyFromFailedReadsAndRejectsInvalidTotals() {
        val root = temp.newFolder()
        val empty = runBlocking { localStorageUsage(root) { error("No files") } }
        assertEquals(0L, empty.bytes)
        assertTrue(empty.breakdown.isEmpty())
        root.resolve("history.db").createNewFile()
        assertTrue(runBlocking { localStorageUsage(root) { FileAllocation(0) } }.breakdown.isEmpty())
        assertThrows(IOException::class.java) {
            runBlocking { localStorageUsage(root.resolve("missing")) { FileAllocation(1) } }
        }
        assertThrows(IllegalStateException::class.java) {
            runBlocking { localStorageUsage(root.resolve("history.db")) { FileAllocation(1) } }
        }
        assertThrows(IllegalStateException::class.java) {
            runBlocking { localStorageUsage(root) { FileAllocation(-1) } }
        }
        assertThrows(ArithmeticException::class.java) {
            runBlocking { localStorageUsage(root) { FileAllocation(Long.MAX_VALUE) } }
        }
    }

    @Test fun rejectsALinkedRootAndPropagatesErrorsEvenAfterCountingSomeFiles() {
        val root = temp.newFolder()
        val link = Files.createSymbolicLink(temp.root.resolve("linked").toPath(), root.toPath())
        assertThrows(IllegalStateException::class.java) {
            runBlocking { localStorageUsage(link.toFile()) { error("Must not scan a linked root") } }
        }
        root.resolve("history.db").createNewFile()
        root.resolve("history.db-wal").createNewFile()
        var files = 0
        val failure = IOException("unreadable")
        val thrown = assertThrows(IOException::class.java) {
            runBlocking {
                localStorageUsage(root) {
                    if (++files == 2) throw failure
                    FileAllocation(8)
                }
            }
        }
        assertSame(failure, thrown)
        assertEquals(2, files)
    }

    @Test fun cancellationStopsTheWalkBeforeTheNextFile() = runBlocking {
        val root = temp.newFolder()
        repeat(5) { File(root, "part-$it").createNewFile() }
        var visited = 0
        val read = launch {
            localStorageUsage(root) {
                visited++
                cancel()
                FileAllocation(1)
            }
            fail("A cancelled read returned a partial total")
        }
        read.join()
        assertTrue(read.isCancelled)
        assertEquals(1, visited)
    }
}
