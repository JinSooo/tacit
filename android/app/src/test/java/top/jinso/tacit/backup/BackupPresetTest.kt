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

    @Test fun pan123AllowsOnlyExistingRelativeFoldersUnderItsWebDavRoot() {
        fun account(folder: String) = BackupPreset.PAN123.account(folder, "", "", "fixture", "example")
        val root = "https://webdav.123pan.cn/webdav/"
        assertEquals(root, account("").base().toString())
        val nested = account("纸 船/日记/")
        val profile = PhoneProfile(nested, newPhoneBackupKey())
        val saved = profile.json()
        val restored = PhoneProfile.from(saved)
        assertEquals(BackupPreset.PAN123, restored.account.preset)
        assertEquals("/webdav/纸 船/日记/", restored.account.base().path)
        assertEquals(nested.endpoint, restored.account.base().toASCIIString())
        assertEquals(profile.key, restored.key)
        // An older client can read the same profile as standard WebDAV.
        val legacy = saved.getJSONObject("account")
        legacy.remove("webdavPreset")
        assertEquals(BackupPreset.WEBDAV, BackupPreset.valueOf(legacy.getString("preset")))
        assertEquals(nested.base(), CloudAccount.fromLocal(legacy).base())
        for (folder in listOf(".", "..", "a/../b", "a/./b", "a//b", "//outside.example", "/else",
            "a/%2E%2E/b", "a%2fb", "a%252Fb", "x\\y", "https://outside.example", "a?query", "a#fragment", "a\nb")) {
            assertEquals(folder, CloudIssue.ADDRESS, assertThrows(CloudFailure::class.java) { account(folder) }.issue)
        }
        fun load(endpoint: String) = CloudAccount.fromLocal(nested.localJson().put("endpoint", endpoint))
        assertEquals(443, load("https://webdav.123pan.cn:443/webdav/folder/").base().port)
        assertEquals("/webdav/纸船/", load(root + "纸船/").base().path)
        for (endpoint in listOf("http://webdav.123pan.cn/webdav/", "https://webdav.123pan.cn.example/webdav/",
            "https://user@webdav.123pan.cn/webdav/", "https://webdav.123pan.cn:8443/webdav/",
            "https://webdav.123pan.cn:0/webdav/", "https://webdav.123pan.cn/webdav-other/",
            "https://webdav.123pan.cn/", root + "a/../b/", root + "%2e%2e/", root + "a%2Fb/",
            root + "a%5Cb/", root + "%252e%252e/", root + "%00/", root + "a?query", root + "a#fragment")) {
            assertEquals(endpoint, CloudIssue.ADDRESS, assertThrows(CloudFailure::class.java) { load(endpoint) }.issue)
        }
        assertThrows(CloudFailure::class.java) { CloudAccount.fromLocal(nested.localJson().put("provider", "S3")) }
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
