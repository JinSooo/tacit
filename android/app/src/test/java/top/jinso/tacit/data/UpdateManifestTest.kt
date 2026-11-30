package top.jinso.tacit.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class UpdateManifestTest {
    private val validSha = "a".repeat(64)

    private fun feed(
        version: String,
        url: String = "https://github.com/JinSooo/tacit/releases/tag/android-v$version",
        apk: String? = null,
        sha256: String? = null,
    ): String {
        val extras = buildString {
            if (apk != null) append(""","apk":"$apk"""")
            if (sha256 != null) append(""","sha256":"$sha256"""")
        }
        return """{"mac":{"version":"9.9.9","url":"https://example.com"},"android":{"version":"$version","url":"$url"$extras}}"""
    }

    @Test fun offersOnlyNewerAndroidBuilds() {
        assertEquals(AppUpdate("0.7.2", "https://github.com/JinSooo/tacit/releases/tag/android-v0.7.2"), UpdateManifest.newer("0.7.1", feed("0.7.2")))
        assertEquals("0.10.0", UpdateManifest.newer("0.9.9", feed("0.10.0"))?.version)
        assertNull(UpdateManifest.newer("0.7.1", feed("0.7.1")))
        assertNull(UpdateManifest.newer("0.7.1", feed("0.7")))
        assertNull(UpdateManifest.newer("0.8.0", feed("0.7.9")))
    }

    @Test fun parsesInAppApkAndSha256WhenBothValid() {
        val apk = "https://github.com/JinSooo/tacit/releases/download/android-v0.7.7/Tacit-0.7.7.apk"
        val update = UpdateManifest.newer("0.7.6", feed("0.7.7", apk = apk, sha256 = validSha.uppercase()))
        assertEquals(AppUpdate("0.7.7", "https://github.com/JinSooo/tacit/releases/tag/android-v0.7.7", apk, validSha), update)
        assertTrue(update!!.canInstallInApp)
    }

    @Test fun fallsBackToReleasePageWhenApkOrShaInvalid() {
        val apk = "https://github.com/JinSooo/tacit/releases/download/android-v0.7.7/Tacit-0.7.7.apk"
        // Missing sha256
        val noSha = UpdateManifest.newer("0.7.6", feed("0.7.7", apk = apk))
        assertFalse(noSha!!.canInstallInApp)
        assertNull(noSha.apk)
        // Non-HTTPS apk URL
        val httpApk = UpdateManifest.newer("0.7.6", feed("0.7.7", apk = "http://example.com/app.apk", sha256 = validSha))
        assertFalse(httpApk!!.canInstallInApp)
        assertNull(httpApk.apk)
        // Malformed sha256
        val badSha = UpdateManifest.newer("0.7.6", feed("0.7.7", apk = apk, sha256 = "not-a-sha"))
        assertFalse(badSha!!.canInstallInApp)
        assertNull(badSha.sha256)
    }

    @Test fun computesFileSha256() {
        val temp = File.createTempFile("tacit-update-test", ".apk")
        try {
            temp.writeBytes("tacit".toByteArray())
            assertEquals("497fd753ad54a793ebebb61b84bf7e82ceaad127f138cef999d85f020410080f", UpdateManifest.sha256Hex(temp))
        } finally {
            temp.delete()
        }
    }

    @Test fun ignoresMalformedFeedsAndDevBuilds() {
        assertNull(UpdateManifest.newer("0.7.1", """{"mac":{"version":"9.9.9","url":"https://example.com"}}"""))
        assertNull(UpdateManifest.newer("0.7.1", feed("0.8.0", url = "http://example.com")))
        assertNull(UpdateManifest.newer("0.7.1", feed("0.8.0-beta")))
        assertNull(UpdateManifest.newer("0.7.1-dev", feed("0.8.0")))
        assertNull(UpdateManifest.newer(null, feed("0.8.0")))
        assertNull(UpdateManifest.newer("0.7.1", "not json"))
    }
}
