package top.jinso.tacit.data

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadSourcesTest {
    @Test fun parsesOnlyDistinctHttpsMirrorsAndRetainsThePrimaryAndDigest() {
        val sha = "a".repeat(64)
        val update = UpdateManifest.newer("0.7.6", """
            {"android":{"version":"0.7.7","url":"https://example.com/release",
              "apk":"https://example.com/Tacit.apk","sha256":"$sha",
              "mirrors":["https://fast.example.com/Tacit.apk","http://example.com/Tacit.apk",42,
                "https://", "https://user:pass@example.com/Tacit.apk","https://fast.example.com/Tacit.apk",
                "https://other.example.com/Tacit.apk"]}}
        """.trimIndent())!!
        assertEquals(listOf("https://fast.example.com/Tacit.apk", "https://other.example.com/Tacit.apk"), update.mirrors)
        assertEquals("https://example.com/Tacit.apk", update.apk)
        assertEquals(sha, update.sha256)
    }

    @Test fun attemptsTheFastestThenMovesOnWhenDownloadOrVerificationFails() = runBlocking {
        val attempts = mutableListOf<String>()
        val speeds = mapOf("primary" to 100.0, "corrupt" to 200.0, "offline" to 300.0)
        val installed = downloadFromSources(listOf("primary", "corrupt", "offline", "primary"), { speeds[it] }) {
            attempts += it
            when (it) {
                "offline" -> false
                "corrupt" -> false
                else -> true
            }
        }
        assertTrue(installed)
        assertEquals(listOf("offline", "corrupt", "primary"), attempts)
    }

    @Test fun keepsUnmeasuredSourcesAsFallbacksAndReportsWhenAllFail() = runBlocking {
        val attempts = mutableListOf<String>()
        val installed = downloadFromSources(listOf("primary", "unmeasured", "fast"), {
            if (it == "fast") 1.0 else null
        }) {
            attempts += it
            false
        }
        assertFalse(installed)
        assertEquals(listOf("fast", "primary", "unmeasured"), attempts)
    }

    @Test fun skipsTheProbeWhenThereIsOnlyOneSource() = runBlocking {
        assertTrue(downloadFromSources(listOf("primary"), { error("probe called for a single source") }) { true })
    }
}
