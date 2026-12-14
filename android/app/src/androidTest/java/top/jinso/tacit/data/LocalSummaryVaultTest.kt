package top.jinso.tacit.data

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.core.Draft
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.applyUploadReceipt
import top.jinso.tacit.sync.uploadBatch
import java.io.File
import java.util.UUID

/**
 * The freshness group and the Vault part of disconnect-or-removed from the shared fixtures, on the real encrypted
 * Vault. Fixture IDs 01–03 are the conversation roots, which the Vault names itself; edit IDs (05) are used as is.
 */
@RunWith(AndroidJUnit4::class)
class LocalSummaryVaultTest {
    private val root = File("/data/local/tmp/tacit-fixtures").takeIf { it.isDirectory }
    private val conversation by lazy { fixture("device-local-conversation.json") }
    private val audio by lazy { fixture("device-local-audio.json") }
    private val hub = SyncDestination("fixture-hub-a", "android-aaaaaaaa")
    private val other = SyncDestination("fixture-hub-b", "android-bbbbbbbb")

    /** The shared files are read from the test APK's assets when present, else from an adb-pushed copy. */
    private fun fixture(name: String): JSONObject {
        val context = InstrumentationRegistry.getInstrumentation().context
        val text = runCatching { context.assets.open("fixtures/$name").bufferedReader().readText() }.getOrNull()
            ?: File(requireNotNull(root) { "Push schema/fixtures to /data/local/tmp/tacit-fixtures" }, name).readText()
        return JSONObject(text)
    }

    private fun freshness(id: String) = conversation.getJSONArray("freshness").let { list ->
        List(list.length()) { list.getJSONObject(it) }.single { it.getString("id") == id }
    }

    @Test fun manualTranscriptionKeepsTheOriginalAndIgnoresLateReceiptsOrCorrections() = isolated {
        pair(hub)
        val id = transcript("检查日志")
        val before = vault.get(id)?.body
        confirm(hub, id)
        fun save(text: String, manual: Boolean) = vault.savePhoneRelisten(setOf(id),
            mapOf(id to mapOf(0 to text)), manual)
        assertTrue(save("检查日止", false))
        val old = vault.pendingPhoneRelisten(hub, 10).single().first
        assertTrue(save("检查日志。", true))
        vault.finishPhoneRelistenDelivery(hub, old)
        assertFalse(save("自动重听", false))
        assertEquals("检查日志。", vault.pendingPhoneRelisten(hub, 10).single().first.lines[0])
        assertEquals("检查日志。", vault.phoneRelistenLines(id)[0])
        assertEquals(before, vault.get(id)?.body)
        val edit = remoteCorrection(id, null, "改查接口。")
        vault.applyChanges(hub, listOf(RecordChange.Correction(edit)))
        assertFalse(save("覆盖手改", true))
        assertTrue(vault.phoneRelistenLines(id).isEmpty())
        assertEquals("改查接口。", vault.latestCorrection(id)?.body)
    }

    @Test fun anEditWithdrawsTheOldSummaryAndOnlyTheNewVersionSavesAndSends() = isolated {
        val case = freshness("ordinary-local-or-synced")
        val expect = case.getJSONObject("expect")
        pair(hub)
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        val (a, b, c) = listOf("a", "b", "c").map(::transcript)
        confirm(hub, a, b, c)
        val old = summary(a, b)
        val untouched = summary(c)
        val oldRevisions = requireNotNull(vault.summaryInputRevisions(old.recordIds))
        assertTrue(vault.saveOwnSummary(old, oldRevisions))
        assertTrue(vault.saveOwnSummary(untouched, requireNotNull(vault.summaryInputRevisions(untouched.recordIds))))
        val sentOld = vault.unsentSummaries(hub).single { it.id == old.id }

        val edit = remoteCorrection(b, "00000000000000000000000005", "改用蓝纸。")
        vault.applyChanges(hub, listOf(RecordChange.Correction(edit)))
        assertEquals(listOf(untouched.id), vault.summaries().map { it.id })
        assertEquals(expect.getJSONArray("untouched").length(), vault.summaries().size)
        // The in-flight result still names the old text.
        assertEquals(expect.getBoolean("oldCommitAccepted"), vault.saveOwnSummary(old, oldRevisions))

        val revisions = requireNotNull(vault.summaryInputRevisions(listOf(a, b)))
        assertEquals(mapOf(a to a, b to "00000000000000000000000005"), revisions)
        assertEquals(revisions, vault.askRevisions(listOf(a, b)))
        val evidence = listOf(listOf(ConversationPointSource(b, "00000000000000000000000005", 0)))
        val rewritten = old.copy(summary = expect.getString("savedSummary"), points = listOf(expect.getString("savedSummary")),
            pointSources = evidence)
        assertTrue(vault.saveOwnSummary(rewritten, revisions))
        val saved = vault.summaries().single { it.id == old.id }
        assertEquals(revisions, saved.recordRevisions)
        assertEquals(evidence, saved.pointSources)

        // The edit came from this hub, so it can check the new version. A late receipt for the old one settles nothing.
        val pending = vault.unsentSummaries(hub)
        assertTrue(pending.any { it.id == old.id && it.recordRevisions == revisions })
        vault.markSummariesSent(hub, listOf(sentOld), setOf(old.id))
        assertEquals(expect.getBoolean("latestUploadAcknowledgedByOldAck"), vault.unsentSummaries(hub).none { it.id == old.id })

        // A local edit withdraws the same way.
        vault.ingest(Draft(Sources.CORRECTION, "Fixture", "再改一次", method = "manual", corrects = c))
        assertTrue(vault.summaries().none { it.id == untouched.id })
    }

    @Test fun privateEditsExitsAndDeletionsWithdrawAndBlockTheOldResultEvenAfterDisconnecting() = isolated {
        for (id in listOf("private-correction", "exit-summary", "delete-root")) {
            pair(hub)
            val (a, b) = listOf("$id-a", "$id-b").map(::transcript)
            confirm(hub, a, b)
            val own = summary(a, b)
            val revisions = requireNotNull(vault.summaryInputRevisions(own.recordIds))
            assertTrue(vault.saveOwnSummary(own, revisions))
            val change = when (id) {
                "private-correction" -> RecordChange.Correction(remoteCorrection(b, null, "私密修正").put("sensitivity", "private"))
                "exit-summary" -> RecordChange.SummaryExclusion(b)
                else -> RecordChange.Delete(b, null, null)
            }
            vault.applyChanges(hub, listOf(change))
            assertTrue(id, vault.summaries().none { it.id == own.id })
            vault.saveSyncConnection(null) // disconnect
            assertFalse(id, vault.saveOwnSummary(own, revisions))
            assertNull(id, vault.summaryInputRevisions(listOf(a, b)))
            assertEquals(id, mapOf(a to a), vault.askRevisions(listOf(a, b)))
            val expect = freshness(id).getJSONObject("expect")
            when (id) {
                "exit-summary" -> assertEquals(expect.getJSONArray("textsRemain").length(), listOf(a, b).count { vault.get(it) != null })
                "delete-root" -> {
                    assertTrue(vault.isRecordDeleted(b))
                    assertNotNull("The rest may be rewritten if long enough", vault.summaryInputRevisions(listOf(a)))
                }
                else -> assertEquals("private", vault.latestCorrection(b)?.sensitivity)
            }
        }
    }

    @Test fun olderSummariesAreNotShownWhenTheyCannotBeProvenCurrent() = isolated {
        val (a, b) = listOf("legacy-a", "legacy-b").map(::transcript)
        vault.ingest(Draft(Sources.CORRECTION, "Fixture", "已修正", method = "manual", corrects = b))
        val unrevised = transcript("legacy-c")
        editDatabase {
            fun insert(table: String, id: String, ids: List<String>) = execSQL(
                "INSERT INTO $table(id,record_ids,start,end,title,summary,points) VALUES(?,?,0,1,'Old','Old summary.','[]')",
                arrayOf(id, JSONArray(ids).toString()))
            insert("own_summaries", "legacy-revised", listOf(a, b))
            insert("own_summaries", "legacy-current", listOf(unrevised))
            insert("mac_summaries", "computer", listOf(a))
        }
        // legacy-own-revised: hidden and eligible again. legacy-summary-without-versions: the computer copy is gone.
        assertEquals(listOf("legacy-current"), vault.summaries().map { it.id })
        assertTrue(vault.macSummaries().isEmpty())
        assertNotNull(vault.summaryInputRevisions(listOf(a, b)))
        assertNotNull(vault.summaryInputRevisions(listOf(a)))
    }

    @Test fun checkingSummariesStaysQuickWithThousandsOfRecordings() = isolated {
        // 2026-12-11: checking each recording on its own, with a scan of every record per check, kept a phone with
        // about 4,000 recordings among its other records on the loading screen for minutes.
        val wire = JSONObject(requireNotNull(vault.wire(transcript("scale-template"))))
        val count = 2_000
        editDatabase {
            beginTransaction()
            try {
                for (i in 0 until 30_000) execSQL(
                    "INSERT INTO records(id,source,ref,title,body,start,sensitivity,redactions,wire) VALUES(?,?,?,'Fixture','样本消息',?,'normal',0,'{}')",
                    arrayOf("other-$i", Sources.NOTE, "note:$i", i.toLong()))
                for (i in 0 until count) {
                    val id = "scale-%05d".format(i)
                    execSQL("INSERT INTO records(id,source,ref,title,body,start,sensitivity,redactions,wire) VALUES(?,?,?,?,?,?,'normal',0,?)",
                        arrayOf(id, Sources.AUDIO, "audio:$id", "Fixture", "对方：第 $i 段", i.toLong(), wire.put("id", id).toString()))
                    execSQL("INSERT INTO own_summaries(id,record_ids,start,end,title,summary,points) VALUES(?,?,0,1,'纸船','用白纸。','[]')",
                        arrayOf("summary-$id", JSONArray(listOf(id)).toString()))
                }
                setTransactionSuccessful()
            } finally { endTransaction() }
        }
        val started = android.os.SystemClock.elapsedRealtime()
        val shown = vault.summaries()
        val elapsed = android.os.SystemClock.elapsedRealtime() - started
        android.util.Log.i("LocalSummaryVaultTest", "Checking $count summaries took $elapsed ms")
        assertEquals(count, shown.count { it.id.startsWith("summary-scale-") })
        assertTrue("Checking $count summaries took $elapsed ms", elapsed < 1_500)
    }

    @Test fun deletingAnEditCannotReviveAnUnversionedSummaryOrLeaveItsDelivery() = isolated {
        pair(hub)
        vault.saveSummaryModel(JSONObject().put("enabled", true))
        val root = transcript("legacy-edit-root")
        confirm(hub, root)
        val edit = remoteCorrection(root, null, "改用蓝纸。")
        val correctionId = edit.getString("id")
        vault.applyChanges(hub, listOf(RecordChange.Correction(edit)))
        assertEquals(mapOf(root to correctionId), vault.summaryInputRevisions(listOf(root)))
        editDatabase {
            execSQL("INSERT INTO own_summaries(id,record_ids,start,end,title,summary,points) VALUES(?,?,0,1,'Old','Use blue paper.','[]')",
                arrayOf(root, JSONArray(listOf(root)).toString()))
            execSQL("INSERT INTO summary_deliveries VALUES(?,?)", arrayOf(other.hub, root))
        }

        vault.applyChanges(hub, listOf(RecordChange.Delete(correctionId, null, null)))

        assertEquals(mapOf(root to root), vault.summaryInputRevisions(listOf(root)))
        assertTrue("Deleted edit's summary must not reappear", vault.ownSummaries().none { it.id == root })
        assertTrue("Deleted edit's summary must not be queued", vault.unsentSummaries(hub).none { it.id == root })
        editDatabase {
            rawQuery("SELECT 1 FROM summary_deliveries WHERE id=?", arrayOf(root)).use { assertFalse(it.moveToFirst()) }
        }
    }

    @Test fun aStaleSyncSnapshotCannotRestoreTheRetiredAudioPolicy() = isolated {
        val legacy = JSONObject().put("retention_days", 0)
        vault.pairSyncConnection(connection(hub).put("audio", legacy))
        val round = requireNotNull(vault.syncConnection())
        vault.saveSyncConnection(round.put("manual", "fixture"))
        assertNotNull("The policy is still needed by an incomplete migration", vault.syncConnection()?.optJSONObject("audio"))

        vault.retireLegacyAudioPolicy()
        vault.saveSyncConnection(round.put("lastSync", 123))

        assertEquals(123L, vault.syncConnection()?.getLong("lastSync"))
        assertNull(vault.syncConnection()?.optJSONObject("audio"))
    }

    @Test fun disconnectOrRemovalOnlyDropsWhatCameFromTheComputer() = isolated {
        val case = audio.getJSONArray("cases").let { list -> List(list.length()) { list.getJSONObject(it) } }
            .single { it.getString("id") == "disconnect-or-removed" }
        for (removed in listOf(false, true)) {
            pair(hub)
            vault.saveSummaryModel(JSONObject().put("enabled", true))
            val kept = transcript("kept-$removed")
            val excluded = transcript("excluded-$removed")
            val privateRoot = transcript("private-$removed")
            val deleted = transcript("deleted-$removed")
            confirm(hub, kept, excluded, privateRoot, deleted)
            val own = summary(kept)
            assertTrue(vault.saveOwnSummary(own, requireNotNull(vault.summaryInputRevisions(own.recordIds))))
            vault.receiveSummaryKnownTerms(hub, JSONArray(listOf("纸船")))
            assertNotNull(vault.currentSummaryTerms())
            vault.applyChanges(hub, listOf(RecordChange.SummaryExclusion(excluded),
                RecordChange.Correction(remoteCorrection(privateRoot, null, "私密").put("sensitivity", "private"))))
            val pendingDelete = transcript("pending-delete-$removed")
            confirm(hub, pendingDelete)
            vault.delete(pendingDelete)
            assertEquals(listOf(pendingDelete), vault.pendingDeletes(hub))
            vault.applyChanges(hub, listOf(RecordChange.Delete(deleted, null, null)))

            if (removed) vault.saveSyncConnection(connection(hub).put("removed", true)) else vault.saveSyncConnection(null)
            // A late reply from the old destination changes nothing.
            vault.receiveSummaryKnownTerms(hub, JSONArray(listOf("迟到")))
            vault.applyChanges(hub, listOf(RecordChange.Delete(kept, null, null)))

            val expect = case.getJSONObject("expect")
            assertEquals(expect.getJSONArray("own").length(), vault.summaries().count { it.id == own.id })
            assertNotNull(vault.get(kept))
            assertTrue(vault.isRecordDeleted(deleted))
            assertEquals(setOf(excluded), vault.summaryExclusions(listOf(excluded)))
            assertEquals("private", vault.latestCorrection(privateRoot)?.sensitivity)
            assertNull("Known terms are computer content", vault.currentSummaryTerms())
            assertTrue(vault.summaryKnownTerms().isEmpty())
            pair(other)
            assertFalse(expect.getBoolean("oldHubDeleteGuaranteed"))
            assertTrue("The old destination's delete queue is not carried over", vault.pendingDeletes(other).isEmpty())
            vault.saveSyncConnection(null)
        }
    }

    private inner class Fixture(val context: Context) {
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        var vault = Vault(context, prefs)

        fun editDatabase(change: SQLiteDatabase.() -> Unit) {
            vault.close()
            val key = Keys(context).databaseKey(true)
            try {
                SQLiteDatabase.openOrCreateDatabase(File(context.noBackupFilesDir, "history.db"), key, null, null).use { it.change() }
            } finally { key.fill(0) }
            vault = Vault(context, prefs)
        }

        fun pair(destination: SyncDestination) = vault.pairSyncConnection(connection(destination))
        fun transcript(label: String) = requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", "对方：$label",
            sourceRef = "audio:$label-${UUID.randomUUID()}", method = "asr")))
        fun confirm(destination: SyncDestination, vararg ids: String) {
            val batch = vault.uploadBatch(destination).map { it.first }.filter { it in ids }
            vault.applyUploadReceipt(destination, batch, JSONObject().put("accepted", batch.size).put("duplicates", 0).put("rejected", JSONArray()))
        }
        fun summary(vararg ids: String) = ConversationSummary(ids.first(), ids.toList(), 10, 20, "纸船试验", "用白纸。", listOf("用白纸。"))
        fun remoteCorrection(parent: String, id: String?, body: String) = JSONObject(vault.wire(parent)!!).apply {
            put("id", id ?: top.jinso.tacit.core.Ids.next()).put("corrects", parent).put("source", Sources.CORRECTION)
                .put("device", "mac-fixture").put("body", body)
            remove("source_ref")
        }
    }

    private fun connection(destination: SyncDestination) = JSONObject().put("hub", destination.hub).put("device", destination.device)

    private fun isolated(test: Fixture.() -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "local-summary-${UUID.randomUUID()}"
        val dir = File(base.noBackupFilesDir, name)
        val prefNames = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(prefNames::add), mode)
        }
        val fixture = Fixture(context)
        try {
            fixture.test()
        } finally {
            fixture.vault.close()
            dir.deleteRecursively()
            prefNames.forEach(base::deleteSharedPreferences)
        }
    }
}
