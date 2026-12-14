package top.jinso.tacit.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.*
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiMessage
import top.jinso.tacit.i18n.UiStrings
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class FirstModelDownloadTest {
    @get:Rule val compose = createComposeRule()

    @Test fun interruptedDownloadCanRetryAndContinueFirstRecording() {
        val root = File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, UUID.randomUUID().toString())
        check(root.mkdir())
        val bytes = ByteArray(128 * 1024) { it.toByte() }
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        val model = SpeechModelResource("fixture.onnx", "https://fixture.invalid/model", bytes.size.toLong(), digest)
        val disconnect = CountDownLatch(1)
        val first = LoopbackServer { _, _, output ->
            output.reply(bytes, bytes.size / 2)
            check(disconnect.await(10, TimeUnit.SECONDS))
        }
        val worker = Executors.newSingleThreadExecutor()
        val downloader = SpeechModelDownload(listOf(model), openConnection = {
            URL(first.origin + it.path).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        })
        var preparation by mutableStateOf(SpeechPreparationState(totalBytes = model.bytes))
        lateinit var labels: UiStrings
        var retries = 0
        fun download() {
            val cancel = ModelDownloadCancellation()
            preparation = SpeechPreparationState(SpeechPreparationPhase.DOWNLOADING, totalBytes = model.bytes)
            worker.execute {
                val result = runCatching {
                    val stage = downloader.prepare(root, cancel) { received, _ ->
                        preparation = preparation.copy(receivedBytes = received, message = UiMessage(R.string.model_downloading))
                    }
                    // Exercise the real download, hash check and commit boundary without loading a fake ONNX into ASR.
                    activatePreparedSpeechModels(stage, cancel,
                        validate = { check(File(it, model.path).readBytes().contentEquals(bytes)) },
                        activate = { check(it.renameTo(File(root, "active"))) })
                }
                preparation = preparation.finished(result.exceptionOrNull())
            }
        }
        fun visible(text: String) {
            compose.waitUntil(15_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText(text).assertIsDisplayed()
        }
        try {
            compose.setContent {
                ProvideUiLocalization {
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        labels = uiStrings()
                        val state = AudioState(recording = true, modelsReady = preparation.phase == SpeechPreparationPhase.READY,
                            message = null)
                        val notice = recordingNotice(state, true, true, true, false, labels, preparation = preparation)
                        Column {
                            if (notice is RecordingNotice.Models) RecordingModelNotice(
                                notice, preparation, ::download, { error("Unexpected cancel") }, { retries++ },
                            )
                            Text(labels.text(firstRecordingHint(state, myVoiceOverview(emptyList(), false), notice)))
                        }
                    }
                }
            }
            compose.waitForIdle()
            val start = labels.text(R.string.models_download_with_size, labels.speechModelSize())
            val retry = labels.text(R.string.retry)
            val reason = labels.text(R.string.model_download_unreachable)
            compose.onNodeWithText(start).assertIsDisplayed().performClick()
            visible(labels.text(R.string.model_downloading))
            visible(labels.text(R.string.download_percent, 50))
            disconnect.countDown()
            first.close()
            visible(reason)
            compose.onNodeWithText(retry).assertIsDisplayed().assertHasClickAction()
            assertTrue(root.listFiles()!!.isEmpty())
            LoopbackServer(first.port) { _, _, output -> output.reply(bytes) }.use {
                compose.onNodeWithText(retry).performClick()
                visible(labels.text(R.string.first_recording_unknown))
                assertEquals(1, retries)
                assertArrayEquals(bytes, File(root, "active/${model.path}").readBytes())
                for (text in listOf(start, retry, reason)) compose.onNodeWithText(text).assertDoesNotExist()
            }
        } finally {
            disconnect.countDown()
            first.close()
            worker.shutdownNow()
            worker.awaitTermination(5, TimeUnit.SECONDS)
            root.deleteRecursively()
        }
    }
}
