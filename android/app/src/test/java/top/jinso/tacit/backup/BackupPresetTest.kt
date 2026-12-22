package top.jinso.tacit.backup

import java.io.File
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BackupPresetTest {
    private val fixture = JSONObject(File("../../schema/fixtures/backup-providers.json").readText())

    @Test fun providersAndKeepLimitsFollowSharedFixture() {
        val presets = fixture.getJSONArray("presets")
        val id = "ac".repeat(16)
        val area = "us-west-004"
        val dav = "https://fixture.infini-cloud.net/dav/"
        repeat(presets.length()) {
            val row = presets.getJSONObject(it)
            val preset = BackupPreset.valueOf(row.getString("id").uppercase())
            val address = when (preset) {
                BackupPreset.R2 -> id
                BackupPreset.INFINICLOUD -> dav
                else -> ""
            }
            val account = preset.account(address, area, "sample-bucket", "fixture", "example")
            assertEquals(row.getString("provider"), account.provider.name.lowercase())
            assertEquals(row.getString("endpoint").replace("{account}", id).replace("{region}", area).ifEmpty { dav }, account.endpoint)
            assertEquals(row.getString("region").replace("{region}", area), account.region)
            assertEquals(row.getLong("storageBytes"), preset.storageBytes)
            assertEquals(row.getLong("monthlyUploadBytes"), preset.monthlyUploadBytes)
            assertEquals(preset, CloudAccount.fromLocal(account.localJson()).preset)
        }
        val limits = fixture.getJSONObject("retention")
        assertEquals(limits.getInt("defaultKeep"), DEFAULT_KEEP)
        assertEquals(limits.getInt("minKeep")..limits.getInt("maxKeep"), keepRange)
    }

    @Test fun generatedHostsAndFoldersCannotRedirectCredentials() {
        for (host in listOf("storage.example", "fixture.teracloud.jp.example", "fixture.infini-cloud.net:8443")) {
            val invalid = runCatching { BackupPreset.INFINICLOUD.account("https://$host/dav/", "", "", "fixture", "example") }
            assertTrue(invalid.exceptionOrNull() is CloudFailure)
        }
        val folder = BackupPreset.JIANGUOYUN.account("纸 船/日记", "", "", "fixture", "example")
        assertEquals("dav.jianguoyun.com", folder.base().host)
        assertEquals("/dav/纸 船/日记/", folder.base().path)
        for (bad in listOf("../outside", "a/../b", "a/%2f", "x\\y", "https://outside.example")) {
            for (preset in listOf(BackupPreset.JIANGUOYUN, BackupPreset.R2, BackupPreset.B2)) {
                assertThrows(CloudFailure::class.java) { preset.account(bad, bad, "sample-bucket", "fixture", "example") }
            }
        }
    }

    @Test fun oldProfileKeepsScopeAndCustomDestinationUntilExplicitBackup() {
        val account = CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", "test")
        val old = PhoneProfile(account, newPhoneBackupKey(), PhoneScope(false, false)).json()
        old.getJSONObject("account").remove("preset")
        old.remove("month")
        old.remove("uploaded")
        val profile = PhoneProfile.from(old)
        assertEquals(BackupPreset.WEBDAV, profile.account.preset)
        assertEquals(PhoneScope(false, false), profile.updated(42).scope)
        val after = profile.updated(42, PhonePoint("id", 100, 1, PhoneScope.All))
        assertEquals(PhoneScope.All, after.scope)
        assertEquals(42L, PhoneProfile.from(after.json()).uploadedThisMonth())
    }

    @Test fun monthlyQuotaIsIndependentOfStoredBytes() {
        val usage = BackupUsage(1, 8_999_999_999, 1, 100)
        assertTrue(usage.warn(BackupPreset.R2, 0))
        assertFalse(usage.warn(BackupPreset.INFINICLOUD, 0))
        assertFalse(usage.warn(BackupPreset.JIANGUOYUN, 0))
        assertTrue(usage.warn(BackupPreset.JIANGUOYUN, 899_999_900))
        assertFalse(usage.warn(BackupPreset.S3, Long.MAX_VALUE))
    }
}
