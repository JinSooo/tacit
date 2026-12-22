package top.jinso.tacit.data

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

class RecordingIntentTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun failedPreferenceWriteCannotInterruptTeardownOrRestoreOnReopen() {
        val storage = Storage(temp.newFolder())
        val intent = storage.process()
        assertTrue(intent.wanted)
        storage.write = { value ->
            assertFalse("Capture must already be stopped when the commit runs", storage.capturing)
            assertFalse("In-process recovery must already be disarmed", intent.wanted)
            assertFalse(value)
            false
        }

        intent.stop { storage.capturing = false }

        assertFalse(storage.capturing)
        assertFalse(intent.wanted)
        assertEquals(RecordingStopResult.FENCED, intent.stopResult)
        assertTrue("The failed commit left an enabled preference on disk", storage.saved)
        assertFalse("A new process must honor the stop fence", storage.process().wanted)
    }

    @Test fun bothWritesFailButThisProcessStillStaysStopped() {
        val storage = Storage(temp.newFile()) // Can't create the fence under a regular file.
        storage.write = { throw IOException("preference write failed") }
        val intent = storage.process()

        intent.stop { storage.capturing = false }

        assertFalse(storage.capturing)
        assertFalse(intent.wanted)
        assertEquals(RecordingStopResult.FAILED, intent.stopResult)
    }

    @Test fun cleanStopDoesNotRequireTheFallbackStore() {
        val storage = Storage(temp.newFile()) // The successful preference write is sufficient.
        val intent = storage.process()
        intent.stop { storage.capturing = false }

        assertFalse(storage.capturing)
        assertEquals(RecordingStopResult.SAVED, intent.stopResult)
        assertFalse(storage.process().wanted)
    }

    @Test fun explicitStartClearsAStopFenceOnlyAfterEnablingIsSaved() {
        val storage = Storage(temp.newFolder())
        storage.write = { false }
        val intent = storage.process()
        intent.stop { storage.capturing = false }
        assertFalse(intent.start())
        assertFalse(intent.wanted)
        assertFalse(storage.process().wanted)

        storage.write = storage::save
        assertTrue(intent.start())
        assertEquals(RecordingStopResult.SAVED, intent.stopResult)
        assertTrue(storage.process().wanted)
    }

    @Test fun failedInitialStartRollsBackAnInMemoryEnable() {
        val storage = Storage(temp.newFolder()).apply { saved = false }
        val writes = mutableListOf<Boolean>()
        storage.write = {
            writes += it
            !it && storage.save(it)
        }
        val intent = storage.process()
        assertFalse(intent.wanted)

        assertFalse(intent.start())

        assertEquals(listOf(true, false), writes)
        assertFalse(intent.wanted)
        assertFalse(storage.process().wanted)
    }

    @Test fun failedStartExplainsTheStartFailureEvenWhenRollbackNeedsTheFence() {
        for (canFence in listOf(true, false)) {
            val storage = Storage(if (canFence) temp.newFolder() else temp.newFile()).apply { saved = false }
            storage.write = { false }
            val intent = storage.process()
            assertFalse(intent.start())
            assertFalse(intent.wanted)
            assertEquals(if (canFence) RecordingStopResult.START_FAILED else RecordingStopResult.START_UNCONFIRMED, intent.stopResult)
            assertFalse(storage.process().wanted)
        }
    }

    @Test fun failedSyncWhenClearingFenceRollsBackTheEnabledPreference() {
        val storage = Storage(temp.newFolder())
        val intent = storage.process()
        storage.write = { false }
        intent.stop { storage.capturing = false }
        assertFalse(storage.process().wanted)
        storage.write = storage::save
        storage.sync = { throw IOException("directory sync failed") }

        assertFalse(intent.start())

        assertFalse(intent.wanted)
        assertFalse(storage.saved)
        assertFalse(storage.process().wanted)
    }

    private class Storage(private val directory: File) {
        var saved = true
        var capturing = true
        var write: (Boolean) -> Boolean = ::save
        var sync: () -> Unit = {}
        fun save(wanted: Boolean): Boolean {
            saved = wanted
            return true
        }
        fun process(): RecordingIntent {
            // Match SharedPreferences: a failed commit still updates the value in memory.
            var memory = saved
            return RecordingIntent({ memory }, { memory = it; write(it) }, { directory }, { sync() })
        }
    }
}
