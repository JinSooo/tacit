package top.jinso.tacit.ui

import android.content.ContextWrapper
import android.os.Looper
import android.system.Os
import android.text.format.Formatter
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.RandomAccessFile
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.R
import top.jinso.tacit.audio.LocalTranscription
import top.jinso.tacit.audio.PreciseModelFiles
import top.jinso.tacit.audio.PreciseModelPreview
import top.jinso.tacit.audio.TiedWeights
import top.jinso.tacit.audio.TranscriptionSettings
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.GroupCard

class LocalStorageSectionTest {
    @get:Rule val compose = createComposeRule()
    @get:Rule val temp = TemporaryFolder()

    @Test fun maintenanceRefreshesTheOpenModelRowAndInvalidatesOldConfirmation() {
        val root = temp.newFolder()
        val context = object : ContextWrapper(InstrumentationRegistry.getInstrumentation().targetContext) {
            override fun getNoBackupFilesDir() = root
        }
        val model = LocalTranscription.directory(context).apply { mkdir() }
        val weights = model.resolve("model.safetensors").apply { writeBytes(ByteArray(128_000) { 1 }) }
        val partial = TiedWeights.partial(weights).apply { writeBytes(ByteArray(256_000) { 2 }) }
        val files = PreciseModelFiles(model)
        val fast = TranscriptionSettings()
        val before = checkNotNull(files.preview(fast))
        var requested: PreciseModelPreview? = null
        lateinit var labels: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                labels = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    val result by rememberPreciseModelPreview(0, 0, false) { files.preview(fast) }
                    result?.getOrThrow()?.let { shown ->
                        GroupCard {
                            PreciseModelCleanup(shown, false, retry = {}) { requested = it }
                        }
                    }
                }
            }
        }
        fun waitForSize(bytes: Long) = compose.waitUntil(5_000) {
            compose.onAllNodesWithText(Formatter.formatFileSize(context, bytes)).fetchSemanticsNodes().isNotEmpty()
        }
        waitForSize(before.bytes)
        val delete = hasText(labels.text(R.string.delete))
        compose.onNode(delete).performClick()
        compose.onNode(isDialog()).assertExists()
        // The actual maintenance path can release a partial even on battery or in legacy mode.
        LocalTranscription.compactInstalled(context) { true }
        assertFalse(partial.exists())
        assertEquals(128_000L, weights.length())
        waitForSize(weights.length())
        compose.onNode(isDialog()).assertDoesNotExist()
        compose.runOnIdle { assertNull(requested) }
        compose.onNode(delete).performClick()
        compose.onNode(delete and hasAnyAncestor(isDialog())).performClick()
        compose.runOnIdle { assertEquals(files.preview(fast), requested) }
        assertEquals(0L, files.release(before, fast).bytes)
        assertEquals(128_000L, weights.length())
    }

    @Test fun visibleChangesKeepTheExpandedTotalUntilReadyAndReturningReadsAgain() {
        val root = temp.newFolder()
        val history = root.resolve("history.db").apply { writeBytes(ByteArray(16_384) { 1 }) }
        val audio = root.resolve("audio").apply { mkdir() }.resolve("sample")
        val changes = MutableStateFlow(0L)
        val refreshes = localStorageRefreshes(changes, cooldownMillis = 50)
        val reads = AtomicInteger()
        val release = CountDownLatch(1)
        val context = object : ContextWrapper(InstrumentationRegistry.getInstrumentation().targetContext) {
            override fun getNoBackupFilesDir(): File {
                if (reads.incrementAndGet() == 2) check(release.await(15, TimeUnit.SECONDS))
                return root
            }
        }
        fun size(vararg files: File) = Formatter.formatShortFileSize(context, files.sumOf { Os.stat(it.path).st_blocks * 512 })
        val before = size(history)
        var active by mutableStateOf(true)
        lateinit var labels: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                labels = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp)) {
                        ActiveScope(active) { LocalStorageSection(context, 0, false, refreshes) {} }
                    }
                }
            }
        }
        val title = hasText(labels.text(R.string.local_storage_usage))
        val recordings = hasText(labels.text(R.string.local_storage_recordings))
        fun waitForTotal(bytes: String) = compose.waitUntil(10_000) {
            compose.onAllNodes(title and hasText(bytes)).fetchSemanticsNodes().isNotEmpty()
        }
        waitForTotal(before)
        compose.onNode(title).performClick()
        compose.onNodeWithText(labels.text(R.string.local_storage_history)).assertExists()
        audio.writeBytes(ByteArray(128_000) { 2 })
        val after = size(history, audio)
        assertNotEquals(before, after)
        try {
            changes.value++
            compose.waitUntil(10_000) { reads.get() == 2 }
            compose.onNode(title and hasText(before)).assertExists()
            compose.onNodeWithText(labels.text(R.string.local_storage_history)).assertExists()
        } finally {
            release.countDown()
        }
        waitForTotal(after)
        compose.onNode(recordings).assertExists()
        compose.runOnIdle { active = false }
        compose.waitUntil(10_000) { changes.subscriptionCount.value == 0 }
        assertTrue(audio.delete())
        changes.value++
        compose.runOnIdle {
            assertEquals(2, reads.get())
            active = true
        }
        waitForTotal(before)
        compose.onNode(recordings).assertDoesNotExist()
        assertEquals(3, reads.get())
    }

    @Test fun loadingAndFailureLeaveCleanupUsableAndRefreshKeepsOnlyNonemptyDetails() {
        val root = temp.newFolder()
        val history = root.resolve("history.db").apply { writeBytes(ByteArray(16_384) { 1 }) }
        val imported = root.resolve("media-imports").apply { mkdir() }.resolve("sample.blob")
        imported.writeBytes(ByteArray(40_000) { 4 })
        val audio = root.resolve("audio").apply { mkdir() }.resolve("sample")
        RandomAccessFile(audio, "rw").use { it.seek(32L * 1024 * 1024); it.write(1) }
        // The Android sandbox denies link(2). JVM tests cover multi-link accounting.
        Files.createSymbolicLink(root.resolve("link").toPath(), history.toPath())
        val dir = root.resolve("qwen3-asr-0.6b").apply { mkdir() }
        val model = dir.resolve("merges.txt").apply { writeBytes(ByteArray(262_144) { 2 }) }
        val files = PreciseModelFiles(dir)
        val fast = TranscriptionSettings()
        val preview = checkNotNull(files.preview(fast))
        val reads = AtomicInteger()
        val release = CountDownLatch(1)
        val context = object : ContextWrapper(InstrumentationRegistry.getInstrumentation().targetContext) {
            override fun getNoBackupFilesDir(): File {
                check(Looper.myLooper() != Looper.getMainLooper())
                if (reads.incrementAndGet() == 1) {
                    check(release.await(15, TimeUnit.SECONDS))
                    return root.resolve("missing")
                }
                return root
            }
        }
        fun size(vararg files: File) = Formatter.formatShortFileSize(context, files.sumOf { Os.stat(it.path).st_blocks * 512 })
        val before = size(history, audio, imported, model)
        val after = size(history, audio, imported)
        assertNotEquals(before, after)
        var refresh by mutableIntStateOf(0)
        val refreshes = localStorageRefreshes(MutableStateFlow(0L), MutableStateFlow(0L))
        var requested: PreciseModelPreview? = null
        lateinit var labels: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                labels = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp).verticalScroll(rememberScrollState())) {
                        LocalStorageSection(context, refresh, preparing = false, refreshes = refreshes) {}
                        if (refresh == 0) GroupCard {
                            PreciseModelCleanup(preview, false, { fail() }) { requested = it }
                        }
                    }
                }
            }
        }
        fun node(id: Int) = compose.onNodeWithText(labels.text(id))
        fun waitFor(matcher: SemanticsMatcher) = compose.waitUntil(10_000) {
            compose.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()
        }
        try {
            compose.waitUntil(10_000) { reads.get() == 1 }
            node(R.string.delete).assertIsEnabled().performClick()
            node(R.string.confirm_precise_cleanup).assertIsDisplayed()
            node(R.string.cancel).performClick()
            compose.runOnIdle { assertNull(requested) }
        } finally {
            release.countDown()
        }
        waitFor(hasText(labels.text(R.string.local_storage_unavailable)))
        node(R.string.delete).assertIsEnabled()
        compose.onNodeWithText(Formatter.formatShortFileSize(context, 0)).assertDoesNotExist()
        node(R.string.retry).performClick()
        val title = hasText(labels.text(R.string.local_storage_usage))
        waitFor(title and hasText(before))
        node(R.string.local_storage_models).assertDoesNotExist()
        compose.onNode(title).performClick()
        for (id in listOf(R.string.local_storage_models, R.string.local_storage_history, R.string.local_storage_recordings,
            R.string.local_storage_imports)) {
            node(id).performScrollTo().assertIsDisplayed().assertHasNoClickAction()
        }
        node(R.string.local_storage_other).assertDoesNotExist()
        node(R.string.delete).performScrollTo().performClick()
        compose.onNode(hasText(labels.text(R.string.delete)) and hasAnyAncestor(isDialog())).performClick()
        val shown = compose.runOnIdle { checkNotNull(requested) }
        assertEquals(preview, shown)
        assertEquals(shown.bytes, files.release(shown, fast).bytes)
        compose.runOnIdle { refresh++ }
        waitFor(title and hasText(after))
        node(R.string.local_storage_models).assertDoesNotExist()
        node(R.string.local_storage_recordings).assertExists()
        node(R.string.local_storage_imports).assertExists()
        assertEquals(40_000L, imported.length())
        compose.onNode(title).performScrollTo().performClick()
        node(R.string.local_storage_recordings).assertDoesNotExist()
        assertEquals(3, reads.get())
    }
}
