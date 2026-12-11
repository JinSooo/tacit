package top.jinso.tacit.data

import androidx.test.platform.app.InstrumentationRegistry
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.ui.diagnosticIssueUri
import java.io.File
import java.time.Instant

class RecentOperationStoreTest {
    @Test fun encryptedTablesRetainHistoryAfterReceiptAndKeepDeliveryScopedToTheActivePairing() {
        System.loadLibrary("sqlcipher")
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val dbFile = File.createTempFile("fixture-recent", ".db", context.cacheDir)
        val key = ByteArray(32) { 12 }
        val now = Instant.parse("2026-01-02T03:00:00Z").toEpochMilli()
        val prior = operationScope(SyncDestination("fictional-hub", "fictional-old-pair"))
        val next = operationScope(SyncDestination("fictional-hub", "fictional-new-pair"))
        val offline = RecentOperation(now - 3, RecordingObservation.STARTED)
        val cleared = RecentOperation(now - 2, RecordingObservation.SYSTEM_MUTED)
        val old = RecentOperation(now - 1, RecordingObservation.RESUMED)
        val paired = RecentOperation(now, MicrophoneFailure.READ_FAILED)
        try {
            SQLiteDatabase.openOrCreateDatabase(dbFile, key, null, null).use { db ->
                val store = RecentOperationStore(db, limit = 3)
                store.write(RecentOperation(now - RECENT_OPERATION_RETENTION, DiagnosticButton.RETRY), prior, now, null)
                store.write(offline, null, now, null)
                store.write(cleared, prior, now, null)
                val sent = store.batch(prior, now, 64)!!
                assertEquals(cleared.id, sent.events.single().getString("trace_key"))
                store.acknowledge(prior, sent)
                assertEquals(listOf(cleared, offline), store.snapshot(now, null).events)
                store.write(old, prior, now, null)
                assertNull(store.batch(next, now, 64))
                store.binding(next)
                assertNull(store.batch(prior, now, 64))
                store.write(paired, next, now, null)
            }
            SQLiteDatabase.openOrCreateDatabase(dbFile, key, null, null).use { db ->
                val store = RecentOperationStore(db, limit = 3)
                val history = store.snapshot(now, null)
                assertTrue(history.incomplete)
                assertEquals(offline.at, history.gapAt)
                assertEquals(listOf(paired, old, cleared), history.events)
                assertEquals(paired.id, store.batch(next, now, 64)!!.events.single().getString("trace_key"))
                val cutoff = now + RECENT_OPERATION_RETENTION
                assertTrue(store.snapshot(cutoff, null).events.isEmpty())
                assertFalse(store.snapshot(cutoff, null).incomplete)
                assertNull(store.batch(next, cutoff, 64))
            }
            assertFalse(dbFile.readBytes().take(16).toByteArray().decodeToString().startsWith("SQLite format"))
        } finally {
            key.fill(0)
            dbFile.delete()
        }
    }

    @Test fun androidBuildsExactlyTheEncodedPreviewUrl() {
        val share = DiagnosticShare.fit("中文 + & # %", listOf("Spaces and + signs & # %", "Line two"),
            emptyList(), "Recent button presses", emptyList())
        val query = share.encodedQuery!!
        val uri = diagnosticIssueUri(query)
        assertEquals("$DIAGNOSTIC_ISSUE_BASE?$query", uri.toString())
        assertEquals(share.title, uri.getQueryParameter("title"))
        assertEquals(share.body, uri.getQueryParameter("body"))
    }
}
