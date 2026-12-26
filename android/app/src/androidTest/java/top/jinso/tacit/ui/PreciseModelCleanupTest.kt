package top.jinso.tacit.ui

import android.content.ContextWrapper
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.R
import top.jinso.tacit.audio.*
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.ui.components.GroupCard

class PreciseModelCleanupTest {
    @get:Rule val compose = createComposeRule()
    @get:Rule val temp = TemporaryFolder()
    private val context get() = object : ContextWrapper(InstrumentationRegistry.getInstrumentation().targetContext) {
        override fun getNoBackupFilesDir(): File = temp.root
    }

    // Sparse fixture files have catalog lengths but never contain weights, recordings or keys.
    private fun fixture(dir: File) {
        check(dir.mkdirs())
        for (resource in LocalTranscription.resources) {
            RandomAccessFile(dir.resolve(resource.path), "rw").use { it.setLength(resource.bytes) }
        }
    }

    @Test fun cancelKeepsExistingModelAndConfirmedReleaseRequiresANewDownload() {
        val app = context
        val dir = LocalTranscription.directory(app)
        fixture(dir)
        val files = PreciseModelFiles(dir)
        val fast = TranscriptionSettings()
        val original = checkNotNull(files.preview(fast))
        assertEquals(LocalTranscription.bytes, original.bytes)
        val existing = LocalTranscription.prepare(app, ModelDownloadCancellation(), { fail() }, true, false) { false }
        existing.use { assertNull(it.temporary) }
        assertTrue(LocalTranscription.ready(app))
        val sentinel = temp.newFile("unrelated").apply { writeText("fixture") }
        var requested: PreciseModelPreview? = null
        lateinit var labels: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                labels = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp)) {
                        GroupCard { PreciseModelCleanup(original, false, { fail() }) { requested = it } }
                    }
                }
            }
        }
        compose.waitForIdle()
        fun button(id: Int) = compose.onNodeWithText(labels.text(id))
        button(R.string.precise_model).assertIsDisplayed()
        button(R.string.delete).performClick()
        button(R.string.confirm_precise_cleanup).assertIsDisplayed()
        button(R.string.cancel).performClick()
        compose.runOnIdle { assertNull(requested) }
        assertTrue(LocalTranscription.ready(app))
        button(R.string.delete).performClick()
        compose.onNode(hasText(labels.text(R.string.delete)) and hasAnyAncestor(isDialog())).performClick()
        val shown = compose.runOnIdle { checkNotNull(requested) }
        assertEquals(original.bytes, files.release(shown, fast).bytes)
        assertFalse(LocalTranscription.ready(app))
        assertEquals("fixture", sentinel.readText())
        assertThrows(SpeechModelProblem::class.java) {
            LocalTranscription.prepare(app, ModelDownloadCancellation(), { fail() }, true, false) { false }
        }
    }

    @Test fun oldVersionModeKeepsFullWeightsAndCleansOnlyInterruptedStages() {
        val app = context
        val dir = LocalTranscription.directory(app)
        fixture(dir)
        val resource = LocalTranscription.resources.single { it.alternates.isNotEmpty() }
        val file = dir.resolve(resource.path)
        val other = dir.resolve("custom.tied-part").apply { writeText("keep") }
        val part = TiedWeights.partial(file).apply { writeText("interrupted") }
        LocalTranscription.compactInstalled(app) { true }
        assertFalse(part.exists())
        assertEquals("keep", other.readText())
        assertEquals(resource.bytes, file.length())
        assertFalse(LocalTranscription.packed(app))
        RandomAccessFile(file, "rw").use { it.setLength(resource.alternates.single().first) }
        assertTrue(LocalTranscription.packed(app))
        assertThrows(IllegalStateException::class.java) { LocalTranscription.restoreInstalled(app) }
        assertTrue(LocalTranscription.packed(app))
    }

    @Test fun decoderOnlyAcceptsATemporaryDownloadUnderItsOwnRoot() {
        val app = context
        val stage = temp.root.resolve("transcription-download/${UUID.randomUUID()}")
        fixture(stage)
        assertFalse(LocalTranscription.ready(app))
        PreparedPreciseModel(stage).use {
            assertEquals(stage, LocalTranscription.requireModel(app, stage))
            val outside = temp.root.resolve(UUID.randomUUID().toString())
            fixture(outside)
            assertThrows(IllegalArgumentException::class.java) { LocalTranscription.requireModel(app, outside) }
        }
        assertFalse(stage.exists())
        assertFalse(LocalTranscription.ready(app))
    }

    @Test fun platformRegexAndFileReplacementMatchTheSharedWeightSample() {
        val assets = InstrumentationRegistry.getInstrumentation().context.assets
        val fixture = org.json.JSONObject(assets.open("fixtures/tied-weights.json").bufferedReader().use { it.readText() })
        val compact = fixture.getJSONObject("compact")
        val model = SpeechModelResource("model", "", fixture.getLong("bytes"), fixture.getString("sha256"),
            alternates = listOf(compact.getLong("bytes") to compact.getString("sha256")))
        val file = temp.newFile("model")
        file.writeBytes(java.util.Base64.getDecoder().decode(fixture.getString("source")))
        assertTrue(TiedWeights.compact(file, model, ModelDownloadCancellation()))
        assertEquals(compact.getLong("bytes"), file.length())
        assertTrue(TiedWeights.restore(file, model))
        assertArrayEquals(java.util.Base64.getDecoder().decode(fixture.getString("source")), file.readBytes())
    }
}
