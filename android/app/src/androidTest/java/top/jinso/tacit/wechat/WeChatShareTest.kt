package top.jinso.tacit.wechat

import android.content.Intent
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.i18n.AppLocale
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.uploadBatch
import java.time.ZoneId
import java.util.UUID

/** Must match the allowed skip in android/scripts/verify-device.py. */
private const val FRESH_INSTALL_ONLY = "Needs an unpaired, empty installation"

@RunWith(AndroidJUnit4::class)
class WeChatShareTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val target = instrumentation.targetContext
    private val vault = (target.applicationContext as TacitApp).vault
    private val strings = AppLocale.strings(target)

    @Test fun systemShareSheetListsTacitForTheSharesWeChatSends() {
        // WeChat 8.0.80 sends its one export as SEND_MULTIPLE (Xiaomi, 2026-12-11); older builds used SEND.
        val sends = listOf(
            Intent.ACTION_SEND_MULTIPLE to "application/zip",
            Intent.ACTION_SEND to "application/zip",
            Intent.ACTION_SEND to "application/octet-stream",
        )
        for ((action, type) in sends) {
            @Suppress("DEPRECATION")
            val targets = target.packageManager.queryIntentActivities(
                Intent(action).setType(type), android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)
            assertTrue("$action $type", targets.any {
                it.activityInfo.packageName == target.packageName &&
                    it.activityInfo.name == WeChatShareActivity::class.java.name
            })
        }
    }

    @Test fun sendFromTestProviderQueuesOneImportAndRepeatingDoesNotQueueAgain() {
        // It pairs, imports and then unpairs and deletes, so it only runs on an unpaired, empty installation.
        assumeTrue(FRESH_INSTALL_ONLY, vault.syncConnection() == null && vault.count() == 0L)
        val nonce = UUID.randomUUID().toString().take(8)
        val counterpart = "样本乙-$nonce"
        val owner = "样本甲-$nonce"
        val body = "这里是一条虚构文字 $nonce"
        val transcript = "·$owner\n2026年2月3日 01:02\n$body\n\n·$counterpart\n2026年2月3日 01:03\n[视频] 样片.mp4\n"
        val authority = instrumentation.context.packageName
        fun share(multiple: Boolean = false) {
            target.startActivity(Intent().setClassName(authority, WeChatFixtureSender::class.java.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("fixture", transcript).putExtra("multiple", multiple))
        }
        val connection = JSONObject().put("hub", "fixture-hub").put("device", "fixture-android").put("role", "collect")
        try {
            // Open the real entry before pairing and verify it asks the user to connect.
            share()
            waitForText(strings.text(R.string.wechat_import_connect_hint))
            instrumentation.uiAutomation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK)
            waitUntil("unpaired card closes") { findText(strings.text(R.string.wechat_import_connect_hint)) == null }
            assertTrue(vault.list(source = Sources.WECHAT).isEmpty())

            vault.pairSyncConnection(connection)
            val destination = checkNotNull(vault.weChatUploadDestination())
            share()
            click(owner)
            click(strings.text(R.string.wechat_import_save))
            val saved = strings.quantity(R.plurals.wechat_import_saved, 1, 1)
            waitForText(saved)
            assertEquals(1, vault.list(source = Sources.WECHAT).size)
            val (id, wire) = vault.uploadBatch(destination).single()
            val expectedTime = parseWeChatTranscript(transcript, ZoneId.systemDefault())!!.first().time.toInstant()
            assertEquals("fixture-android", wire.getString("device"))
            assertEquals("android.wechat", wire.getString("source"))
            assertEquals("event", wire.getString("kind"))
            assertEquals(expectedTime, java.time.OffsetDateTime.parse(wire.getString("t_start")).toInstant())
            assertFalse(wire.has("t_end"))
            assertEquals("微信 · $counterpart · 我", wire.getString("title"))
            assertEquals(body, wire.getString("body"))
            assertEquals("normal", wire.getString("sensitivity"))
            assertEquals(0, wire.getInt("redactions"))
            assertEquals("file", wire.getJSONObject("capture").getString("method"))
            assertEquals(weChatSourceRef(counterpart, owner, true, "2026-02-03 01:02", body, 0), wire.getString("source_ref"))
            val context = wire.getJSONObject("context")
            assertEquals("com.tencent.mm", context.getString("app"))
            assertEquals(counterpart, context.getString("chat"))
            val extra = context.getJSONObject("extra")
            assertEquals("我", extra.getString("sender"))
            assertEquals(1, extra.getInt("from_me"))
            assertEquals(0, extra.getInt("group"))
            assertEquals("forward", extra.getString("import"))

            waitUntil("success card closes") { findText(saved) == null }
            // WeChat 8.0.80 sends the same export as a one-item SEND_MULTIPLE.
            share(multiple = true)
            waitForText(strings.quantity(R.plurals.wechat_import_previous, 1, 1))
            assertEquals(listOf(id), vault.list(source = Sources.WECHAT).map { it.id })
            assertEquals(listOf(id), vault.uploadBatch(destination).map { it.first })
        } finally {
            vault.list(source = Sources.WECHAT).forEach { vault.delete(it.id) }
            vault.saveSyncConnection(null)
        }
    }

    private fun waitForText(text: String) = waitUntil("showing $text") { findText(text) != null }

    private fun click(text: String) {
        waitUntil("tapping $text") {
            var node = findText(text)
            while (node != null) {
                if (node.isClickable && node.isEnabled && node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return@waitUntil true
                node = node.parent
            }
            false
        }
    }

    // Compose exposes virtual nodes but does not answer findAccessibilityNodeInfosByText, so walk the tree.
    private fun findText(text: String): AccessibilityNodeInfo? {
        val pending = ArrayDeque(listOfNotNull(instrumentation.uiAutomation.rootInActiveWindow))
        while (pending.isNotEmpty()) {
            val node = pending.removeFirst()
            if (node.text?.toString() == text) return node
            for (i in 0 until node.childCount) node.getChild(i)?.let(pending::addLast)
        }
        return null
    }

    private fun waitUntil(description: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 10_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (condition()) return
            SystemClock.sleep(50)
        }
        fail("Timed out $description")
    }
}
