package top.jinso.tacit.ui

import android.database.MatrixCursor
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.backup.outsideArchiveTree
import top.jinso.tacit.backup.outsideFolder

class ArchiveOutputTest {
    @Test fun theSourceItselfIsNeverAnExportTarget() = runBlocking {
        val resolver = InstrumentationRegistry.getInstrumentation().targetContext.contentResolver
        val tree = DocumentsContract.buildTreeDocumentUri("test.archive", "opaque")
        assertFalse(resolver.outsideFolder(tree, DocumentsContract.buildDocumentUri("test.archive", "opaque")))
        assertTrue(resolver.outsideFolder(tree, DocumentsContract.buildDocumentUri("test.other", "opaque")))
    }

    @Test fun androidNineChecksNestedOpaqueIdsAndClosesEveryCursor() = runBlocking {
        val cursors = mutableListOf<MatrixCursor>()
        suspend fun outside(file: String) = outsideArchiveTree("folder", file) { id, columns ->
            MatrixCursor(columns).apply {
                cursors.add(this)
                when (id) {
                    "folder" -> {
                        addRow(arrayOf("index", "application/octet-stream"))
                        addRow(arrayOf("42", Document.MIME_TYPE_DIR))
                    }
                    "42" -> {
                        addRow(arrayOf("folder", Document.MIME_TYPE_DIR))
                        addRow(arrayOf("opaque", "application/zip"))
                    }
                    else -> error("Tried to read a file as a directory")
                }
            }
        }
        assertFalse(outside("index"))
        assertFalse(outside("42"))
        assertFalse(outside("opaque"))
        assertTrue(outside("folder-independent"))
        assertEquals(6, cursors.size)
        assertTrue(cursors.all { it.isClosed })
    }

    @Test fun androidNineRejectsUnavailableOrPartialListings() = runBlocking {
        assertFalse(outsideArchiveTree("folder", "candidate") { _, _ -> null })
        for (status in listOf(DocumentsContract.EXTRA_LOADING, DocumentsContract.EXTRA_ERROR)) {
            assertFalse(outsideArchiveTree("folder", "candidate") { _, columns ->
                MatrixCursor(columns).apply { setExtras(Bundle().apply { putBoolean(status, true) }) }
            })
        }
    }
}
