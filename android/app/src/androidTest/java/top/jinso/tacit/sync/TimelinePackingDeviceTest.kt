package top.jinso.tacit.sync

import android.content.ContextWrapper
import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.security.SecureRandom
import java.time.Instant
import java.time.LocalDate
import java.util.UUID
import javax.crypto.Cipher
import net.zetetic.database.DatabaseErrorHandler
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class TimelinePackingDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val root = File(instrumentation.targetContext.cacheDir, UUID.randomUUID().toString()).apply { mkdirs() }
    private val isolated = object : ContextWrapper(instrumentation.targetContext) {
        override fun getNoBackupFilesDir() = root
    }
    private val owner = "fixture:phone"
    private val date = LocalDate.of(2025, 1, 5)
    private val time = Instant.parse("2025-01-05T09:10:11Z")

    @After fun cleanup() { root.deleteRecursively() }

    private fun encrypt(alias: String, bytes: ByteArray, aad: String? = null): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, timelineKey(alias, true))
        aad?.let { cipher.updateAAD(it.toByteArray()) }
        return cipher.iv + cipher.doFinal(bytes)
    }

    @Test fun previousEncryptedSnapshotKeepsTheOwnerCursorAndPayload() {
        val source = JSONObject().put("epoch", 5).put("cursor", 192).put("days", JSONObject()
            .put(date.toString(), "海风观测站".repeat(3000)))
        File(root, "timeline.cache").writeBytes(encrypt("tacit.timeline.v1", source.toString().toByteArray(), owner))
        val disk = EncryptedTimelineDisk(isolated)
        val before = disk.storedBytes()
        assertEquals(source.toString(), disk.read(owner).toString())
        disk.compact(owner)
        assertTrue(disk.storedBytes() < before / 3)
        assertThrows(Exception::class.java) { disk.read("another owner") }
        assertEquals(source.toString(), EncryptedTimelineDisk(isolated).read(owner).toString())
        disk.clear()
        disk.compact(owner)
        assertNull(disk.read(owner))
    }

    private fun sample(i: Int): TimelineOriginal {
        val text = when (i) {
            1 -> "旧风向标"
            2 -> "蓝色风铃🔔的摆放位置"
            3 -> "蓝色风不同的色风铃"
            205 -> "临时展览取消"
            else -> "海风站第 $i 期。" + ("观察云层和海面，下午整理记录。".repeat(8 + i % 12))
        }
        return TimelineOriginal("r$i", "manual.note", "展板 $i", text, time,
            previousLines = mapOf(0 to "第一版"), relisten = mapOf(1 to null), cacheable = true,
            bodyTruncated = i == 7, versionId = "v$i")
    }

    private fun installPreviousDatabase() {
        System.loadLibrary("sqlcipher")
        val folder = File(root, "sync").apply { mkdirs() }
        val key = ByteArray(32).also(SecureRandom()::nextBytes)
        File(folder, "timeline-originals.key").writeBytes(encrypt("tacit.timeline-originals.v1", key))
        val pass = key.joinToString("", "x'", "'") { "%02x".format(it) }.toByteArray()
        SQLiteDatabase.openOrCreateDatabase(File(folder, "timeline-originals.db"), pass, null,
            DatabaseErrorHandler { _, error -> throw error }).use { db ->
            db.execSQL("CREATE TABLE originals(owner TEXT NOT NULL,id TEXT NOT NULL,until INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(owner,id))")
            db.execSQL("CREATE TABLE shared_days(owner TEXT NOT NULL,date TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(owner,date))")
            db.execSQL("CREATE VIRTUAL TABLE original_fts USING fts5(text,content='',tokenize='trigram')")
            db.execSQL("CREATE VIRTUAL TABLE original_terms USING fts5vocab(original_fts,'instance')")
            db.execSQL("INSERT INTO original_fts(original_fts,rank) VALUES('secure-delete',1)")
            db.execSQL("""CREATE TRIGGER original_insert AFTER INSERT ON originals BEGIN
                INSERT INTO original_fts(rowid,text) VALUES(new.rowid,json_extract(new.data,'$.title') ||
                char(10) || json_extract(new.data,'$.body') || '  '); END""")
            db.execSQL("""CREATE TRIGGER original_delete AFTER DELETE ON originals BEGIN
                INSERT INTO original_fts(original_fts,rowid,text) VALUES('delete',old.rowid,json_extract(old.data,'$.title') ||
                char(10) || json_extract(old.data,'$.body') || '  '); END""")
            db.atomic {
                for (i in 1..1200) {
                    val item = sample(i)
                    db.execSQL("INSERT INTO originals VALUES(?,?,?,?)",
                        arrayOf<Any>(owner, item.id, time.toEpochMilli(), item.encode().toString()))
                }
                db.execSQL("INSERT INTO shared_days VALUES(?,?,?)", arrayOf(owner, date.toString(),
                    JSONObject().put("memo", "展柜".repeat(2048)).toString()))
            }
        }
    }

    @Test fun retryingALargeHistoryPageKeepsOnlyCompleteVersionsAndIsolatesOwners() {
        val rows = (1..200).map { i -> sample(i).copy(
            body = "展柜".repeat(50_000), source = "mac.screen", bodyExpired = true,
            bodyTruncated = i % 17 == 0, versionId = if (i % 13 == 0) null else "rev-$i") }
        val keys = rows.mapTo(linkedSetOf()) { it.id }
        EncryptedTimelineOriginalDisk(isolated).use { disk ->
            disk.replace(owner, keys, rows)
            assertTrue(disk.versions("another", keys).isEmpty())
            val expected = rows.filterNot { it.bodyTruncated || it.versionId == null }
                .associate { it.id to it.versionId!! }
            assertEquals(expected, disk.versions(owner, keys))
            disk.promote(owner, keys)
            assertEquals(rows.filterNot { it.bodyTruncated }.mapTo(mutableSetOf()) { it.id }, disk.shared(owner, keys))
        }
    }

    @Test fun interruptedMigrationKeepsSearchSyncAndWithdrawalsAcrossVacuum() {
        installPreviousDatabase()
        val checkpoint = TextScan("page-3", 5, "page-4", true)
        val before = EncryptedTimelineOriginalDisk(isolated).use { disk ->
            disk.checkpoint(owner, checkpoint)
            disk.promote(owner, setOf("r1", "r2", "r7"))
            assertEquals(setOf("r1","r2"), disk.shared(owner, setOf("r1","r2","r7")))
            val size = disk.storedBytes()
            assertFalse(disk.compactNext())
            assertEquals("r2", disk.candidates(owner, "风铃🔔", null).single().id)
            disk.remove(owner, setOf("r1", "r205"))
            assertTrue(disk.candidates(owner, "风向标", null).isEmpty())
            assertTrue(disk.candidates(owner, "临时展览", null).isEmpty())
            disk.replace(owner, setOf("r4"), listOf(sample(4).copy(body = "修订后的彩灯")), true)
            assertEquals("r4", disk.candidates(owner, "修订后的彩灯", null).single().id)
            // An interrupted replacement must roll back its index removals and the first insert.
            val duplicate = sample(4).copy(body = "无效副本")
            assertThrows(Exception::class.java) {
                disk.replace(owner, setOf("r4"), listOf(duplicate, duplicate), true)
            }
            assertTrue(disk.candidates(owner, "无效副本", null).isEmpty())
            assertEquals("r4", disk.candidates(owner, "彩灯", null).single().id)
            size
        }
        EncryptedTimelineOriginalDisk(isolated).use { disk ->
            assertEquals(listOf(sample(2), sample(700)), disk.read(owner, linkedSetOf("r2", "r700")))
            assertEquals(checkpoint, disk.scan(owner))
            assertTrue(disk.withdrawn(owner).contains("r1"))
            var count = 0
            while (!disk.compactNext()) assertTrue(++count < 100)
            val after = disk.storedBytes()
            instrumentation.sendStatus(1, Bundle().apply { putString("packProbe", "cacheBefore=$before after=$after batches=$count") })
            assertTrue(after < before)
        }
        EncryptedTimelineOriginalDisk(isolated).use { disk ->
            assertTrue(disk.compactNext())
            assertEquals("展柜".repeat(2048), disk.archivedDays(owner).getValue(date).getString("memo"))
            assertEquals(checkpoint, disk.scan(owner))
            val remaining = (2..1200).filter { it != 205 }
            for (group in remaining.chunked(40)) {
                val expected = group.map { if (it == 4) sample(4).copy(body = "修订后的彩灯") else sample(it) }
                assertEquals(expected, disk.read(owner, expected.mapTo(linkedSetOf()) { it.id }))
            }
            assertEquals(mapOf("r2" to "v2","r4" to "v4"), disk.versions(owner,setOf("r2","r7","r4")))
            assertTrue(disk.candidates(owner, "风向标", null).isEmpty())
            assertTrue(disk.candidates(owner, "临时展览", null).isEmpty())
            assertEquals("r2", disk.candidates(owner, "🔔", null).single().id)
            assertEquals("r4", disk.candidates(owner, "彩灯", null).single().id)
            assertEquals("r999", disk.candidates(owner, "第 999 期", null).single().id)
            assertEquals(listOf("r2"), disk.read(owner, disk.candidates(owner, "蓝色风铃", null).map { it.id }.toSet())
                .filter { it.body.contains("蓝色风铃") }.map { it.id })
            assertTrue(disk.candidates("other", "展板", null).isEmpty())
            disk.prune(owner, time.plusSeconds(1))
            assertTrue(disk.candidates(owner, "海风站", null).isEmpty())
            assertEquals(setOf("r2","r4"), disk.candidates(owner, "展板", null).map { it.id }.toSet())
            disk.remove(owner, setOf("r2","r4"))
            assertTrue(disk.candidates(owner, "展板", null).isEmpty())
            disk.discard()
            assertTrue(disk.compactNext())
            assertEquals(0L, disk.storedBytes())
        }
    }
}
