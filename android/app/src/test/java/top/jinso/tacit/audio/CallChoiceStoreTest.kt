package top.jinso.tacit.audio

import java.io.IOException
import java.nio.file.Files
import org.junit.Assert.*
import org.junit.Test

class CallChoiceStoreTest {
    private val voice = CallApp("test.voice", 10001, "Voice", 1)
    private val meeting = CallApp("test.meeting", 10002, "Meeting", 2)
    private val allowed = CallChoice.from(listOf(voice, meeting)).installations

    private class Storage {
        val root = Files.createTempDirectory("call-choice").toFile()
        var prefs: Set<String>? = null
        var writable = true
        var accessible = true
        var syncFails = false
        fun open() = CallChoiceStore(
            directory = { if (accessible) root else throw IOException("unavailable") },
            commit = { if (writable) prefs = it; writable },
            sync = { if (syncFails) throw IOException("directory not synced") },
        )
        fun restored() = open().confirmed(prefs.orEmpty())
    }

    private fun isolated(test: Storage.() -> Unit) {
        val store = Storage()
        try { store.test() } finally { store.root.deleteRecursively() }
    }

    @Test fun restartRequiresBothTheOriginalSelectionAndTheCompleteProof() = isolated {
        prefs = allowed
        assertFalse(restored())
        assertTrue(open().enable(allowed))
        prefs = allowed.reversed().toSet()
        assertTrue(restored())
        prefs = CallChoice.from(listOf(voice.copy(installedAt = 2), meeting)).installations
        assertFalse(restored())
        prefs = allowed
        root.listFiles()!!.single().writeBytes(byteArrayOf(1, 2))
        assertFalse(restored())
    }

    @Test fun storageFullDuringStopLeavesTheOldSettingPowerless() = isolated {
        assertTrue(open().enable(allowed))
        writable = false
        assertTrue(open().revoke())
        assertEquals(allowed, prefs)
        assertFalse(restored())
        assertFalse(open().enable(allowed))
        assertFalse(restored())
    }

    @Test fun clearingPreferencesAlsoStopsRecoveryWhenTheProofCannotBeRemoved() = isolated {
        assertTrue(open().enable(allowed))
        accessible = false
        assertTrue(open().revoke())
        accessible = true
        assertFalse(restored())
    }

    @Test fun noDurableStopReportsFailureUntilTheUserCanRetry() = isolated {
        val first = open()
        assertTrue(first.enable(allowed))
        accessible = false
        writable = false
        assertFalse(first.revoke())
        accessible = true
        assertTrue(first.revoke())
        assertFalse(restored())
    }

    @Test fun incompleteEnableCannotLeaveAnAuthorizationForTheNextLaunch() = isolated {
        syncFails = true
        assertFalse(open().enable(allowed))
        syncFails = false
        assertFalse(restored())
    }
}
