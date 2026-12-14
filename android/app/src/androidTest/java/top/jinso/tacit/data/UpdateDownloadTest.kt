package top.jinso.tacit.data

import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.UpdateCheck.Install
import top.jinso.tacit.ui.LoopbackServer
import top.jinso.tacit.ui.reply
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** Loopback files never reach a real installer. All update preferences and cached files are private to the test. */
class UpdateDownloadTest {
    private val body = ByteArray(512 * 1024) { (it * 3).toByte() }
    private val sha = MessageDigest.getInstance("SHA-256").digest(body).joinToString("") { "%02x".format(it) }

    private class Sandbox(base: Context) : ContextWrapper(base), AutoCloseable {
        val name = UUID.randomUUID().toString()
        val root = File(base.cacheDir, name).apply { mkdirs() }
        val installs = AtomicInteger()
        override fun getCacheDir() = root
        override fun getSharedPreferences(key: String, mode: Int) = baseContext.getSharedPreferences(name, mode)
        override fun startActivity(intent: Intent) { installs.incrementAndGet() }
        override fun close() {
            baseContext.deleteSharedPreferences(name)
            root.deleteRecursively()
        }
    }

    private fun runTransfer(block: suspend CoroutineScope.(Sandbox, UpdateCheck, CountDownLatch, AtomicInteger) -> Unit) {
        Sandbox(InstrumentationRegistry.getInstrumentation().targetContext).use { context ->
            val manifest = """{"android":{"version":"2.1.0","url":"https://example.invalid/release",
                "apk":"https://example.invalid/app.apk","sha256":"$sha"}}"""
            context.getSharedPreferences("update", 0).edit().putString("body", manifest)
                .putLong("checkedAt", System.currentTimeMillis()).commit()
            val release = CountDownLatch(1)
            val requests = AtomicInteger()
            LoopbackServer { _, _, output ->
                when (requests.incrementAndGet()) {
                    1 -> {
                        output.reply(body, body.size / 2)
                        check(release.await(10, TimeUnit.SECONDS))
                        runCatching { output.write(body, body.size / 2, body.size / 2); output.flush() }
                    }
                    2 -> output.reply(ByteArray(body.size)) // Wrong hash despite a complete download.
                    else -> output.reply(body)
                }
            }.use { server ->
                val updates = UpdateCheck(context, "1.0") { _, connect ->
                    (URL(server.origin + "/update").openConnection(Proxy.NO_PROXY) as HttpURLConnection).also(connect)
                }
                try {
                    runBlocking {
                        withTimeout(15_000) {
                            updates.checkIfDue()
                            block(context, updates, release, requests)
                        }
                    }
                } finally { release.countDown() }
            }
        }
    }

    @Test fun leavingPageKeepsOneTransferAndNeverLaunchesInstaller() = runTransfer { context, updates, release, requests ->
        val page = launch { updates.startUpdate(context) }
        val progress = updates.state.first { (it.install as? Install.Downloading)?.received ?: 0L > 0 }
        assertEquals(body.size.toLong(), (progress.install as Install.Downloading).total)
        page.cancelAndJoin()
        updates.startUpdate(context)
        assertTrue(updates.state.value.install is Install.Downloading)
        release.countDown()
        updates.state.first { it.install == Install.Ready }
        assertEquals(1, requests.get())
        assertEquals(0, context.installs.get())
        assertArrayEquals(body, File(context.cacheDir, "updates/Tacit-2.1.0.apk").readBytes())
    }

    @Test fun explicitCancellationRemovesPartialFileAndCorruptRetryCannotInstall() =
        runTransfer { context, updates, release, requests ->
            val page = launch { updates.startUpdate(context) }
            updates.state.first { (it.install as? Install.Downloading)?.received ?: 0L > 0 }
            withContext(Dispatchers.Main) { updates.cancelDownload() }
            release.countDown()
            page.join()
            updates.state.first { it.install == Install.Idle }
            val dir = File(context.cacheDir, "updates")
            assertTrue(dir.listFiles()!!.isEmpty())
            updates.startUpdate(context)
            assertEquals(Install.Failed, updates.state.value.install)
            assertTrue(dir.listFiles()!!.isEmpty())
            updates.startUpdate(context) { false }
            assertEquals(Install.Ready, updates.state.value.install)
            assertEquals(3, requests.get())
            assertEquals(0, context.installs.get())
        }
}
