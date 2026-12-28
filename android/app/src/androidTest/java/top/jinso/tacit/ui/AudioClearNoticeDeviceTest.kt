package top.jinso.tacit.ui

import android.os.Build
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.audio.*
import top.jinso.tacit.core.Draft
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.sources.Sources
import java.io.File
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit.SECONDS

/** Only the isolated emulator application can exercise the recording controls and deletion requests. */
class AudioClearNoticeDeviceTest {
    @get:Rule val compose = createComposeRule()

    @Test fun aStartWaitingForTheMicrophoneIsVisibleAndCanBeCancelledBeforeAnyInputOpens() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
        assumeTrue(Build.HARDWARE == "ranchu" && app.packageName.startsWith("top.jinso.tacit.testclear."))
        val runtime = AudioRuntime.get(app)
        runtime.requireInitialized()
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(app))
        val audio = AudioController(app)
        val yielded = runtime.microphoneYielded.getAndSet(true)
        try {
            runtime.requested = true
            lateinit var strings: UiStrings
            compose.setContent {
                ProvideUiLocalization {
                    strings = uiStrings()
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        SettingsPage(app, 0, {}, { _, _ -> }, null, {}, {}, null, null, {})
                    }
                }
            }
            compose.waitForIdle()
            val waiting = strings.text(R.string.recording_waiting_for_microphone)
            val toggle = compose.onNode(isToggleable() and hasText(strings.text(R.string.recording)))
            toggle.assertIsOn()
            compose.onNodeWithText(waiting).assertIsDisplayed()
            assertFalse(app.prefs.audioCaptureWanted || audio.state().recording)
            toggle.performClick()
            compose.waitUntil(3_000) { !runtime.requested }
            toggle.assertIsOff()
            compose.onNodeWithText(waiting).assertDoesNotExist()
            assertFalse(app.prefs.audioCaptureWanted || audio.state().starting || AudioRuntime.capturing())
        } finally {
            runtime.requested = false
            runtime.microphoneYielded.set(yielded)
            runtime.changed()
        }
    }

    @Test fun aPendingCheckpointCanBeRetriedWithAnEmptyRecordingList() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
        assumeTrue(Build.HARDWARE == "ranchu" && app.packageName.startsWith("top.jinso.tacit.testclear."))
        val runtime = AudioRuntime.get(app)
        runtime.requireInitialized()
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(app))
        val store = runtime.store
        check(app.vault.syncConnection() == null && !store.clearPending && store.clips().isEmpty())
        val marker = File(app.noBackupFilesDir, "audio/delete.checkpoint")
        check(marker.createNewFile())
        val audio = AudioController(app)
        val notices = CopyOnWriteArrayList<String>()
        try {
            val before = audio.timelineAudio().get(10, SECONDS)
            assertTrue(before.scenes.isEmpty() && before.conversationDeletePending)
            lateinit var strings: UiStrings
            compose.setContent {
                ProvideUiLocalization {
                    strings = uiStrings()
                    TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.JADE)) {
                        val enlarged = Density(LocalDensity.current.density, fontScale = 3.2f)
                        CompositionLocalProvider(LocalDensity provides enlarged) {
                            Column(Modifier.safeDrawingPadding().size(320.dp, 280.dp).verticalScroll(rememberScrollState())) {
                                AudioStorageSettings(app) { notices.add(it) }
                            }
                        }
                    }
                }
            }
            compose.waitForIdle()
            val title = strings.text(R.string.finish_audio_delete_title)
            compose.waitUntil(10_000) { compose.onAllNodesWithText(title).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText(strings.text(R.string.delete_local_audio)).assertDoesNotExist()
            compose.onNodeWithText(strings.text(R.string.finish_audio_clear_title)).assertDoesNotExist()
            val retry = compose.onNode(hasText(strings.text(R.string.activity_delete_retry_audio)) or
                hasText(strings.text(R.string.retry))).assertIsDisplayed()
            val window = compose.onNode(hasScrollAction()).getUnclippedBoundsInRoot()
            val action = retry.getUnclippedBoundsInRoot()
            assertTrue("Retry target $action outside $window", action.top >= window.top && action.bottom <= window.bottom)
            retry.performClick()
            compose.waitUntil(10_000) { notices.isNotEmpty() && compose.onAllNodesWithText(title).fetchSemanticsNodes().isEmpty() }
            assertEquals(listOf(strings.text(R.string.finish_audio_delete_done)), notices.toList())
            assertFalse(marker.exists())
            assertFalse(audio.timelineAudio().get(10, SECONDS).conversationDeletePending)
        } finally { marker.delete() }
    }

    @Test fun cancellingAPresetKeepsTheSavedCustomDaysAndAudio() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
        assumeTrue(Build.HARDWARE == "ranchu" && app.packageName.startsWith("top.jinso.tacit.testclear."))
        val runtime = AudioRuntime.get(app)
        runtime.requireInitialized()
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(app))
        val store = runtime.store
        check(app.vault.syncConnection() == null && !store.clearPending && store.clips().isEmpty())
        val previous = app.prefs.retentionDays
        val old = System.currentTimeMillis() - 10 * 86_400_000L
        try {
            app.prefs.retentionDays = 14
            val id = synchronized(runtime.lock) { store.add(ShortArray(SAMPLE_RATE) { 77 }, old) }
            lateinit var strings: UiStrings
            lateinit var proposed: String
            compose.setContent {
                ProvideUiLocalization {
                    strings = uiStrings()
                    proposed = uiFormat().retentionLabel(7)
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        Column(Modifier.safeDrawingPadding().width(320.dp).verticalScroll(rememberScrollState())) {
                            AudioStorageSettings(app) {}
                        }
                    }
                }
            }
            compose.waitForIdle()
            compose.waitUntil(10_000) { compose.onAllNodesWithText("14").fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText(proposed).performScrollTo().performClick()
            val question = strings.text(R.string.retention_shorten_title, proposed)
            compose.waitUntil(10_000) { compose.onAllNodesWithText(question).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText(strings.text(R.string.cancel)).performClick()
            compose.waitForIdle()
            assertEquals(14, app.prefs.retentionDays)
            assertTrue(synchronized(runtime.lock) { store.hasStoredPcm(id) })
            compose.onNodeWithText("14").assertExists()
            compose.onNodeWithText(strings.text(R.string.save)).assertDoesNotExist()
        } finally {
            synchronized(runtime.lock) { store.deleteBetween(old, old + 1000) }
            app.prefs.retentionDays = previous
        }
    }

    @Test fun finishingAClearDoesNotAcknowledgeALaterTimelineDeletion() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
        assumeTrue(Build.HARDWARE == "ranchu" && app.packageName.startsWith("top.jinso.tacit.testclear."))
        val runtime = AudioRuntime.get(app)
        val store = runtime.store
        val vault = app.vault
        runtime.requireInitialized()
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(app))
        check(vault.localConversationRecords().isEmpty() && vault.pendingActivityAudio().isEmpty())
        check(vault.syncConnection() == null && !store.clearPending && store.speakers().isEmpty())
        check(store.clips().isEmpty() && store.unindexedAudioCount() == 0 && store.localVoiceprint() == null)
        val dir = File(app.noBackupFilesDir, "audio")
        check(dir.resolve("daily-pending").list().isNullOrEmpty())
        val start = System.currentTimeMillis() - 10000
        val old = synchronized(runtime.lock) { store.add(ShortArray(SAMPLE_RATE) { 71 }, start) }
        val obstruction = dir.resolve("$old.pcm.enc.bak").also { check(it.mkdir()) }
        val hold = obstruction.resolve("hold").also { check(it.createNewFile()) }
        val id = UUID.randomUUID().toString()
        val file = dir.resolve("$id.pcm.enc")
        val audio = AudioController(app)
        val previousRetention = app.prefs.retentionDays
        try {
            app.prefs.retentionDays = 0
            assertThrows(ExecutionException::class.java) { audio.clearAudio().get(15, SECONDS) }
            assertTrue(store.clearPending)
            val record = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "样稿", "我：明天去图书馆。", start + 2000,
                start + 3000, sourceRef = "audio:$id", method = "asr"), ZoneOffset.UTC, localOnlyAudio = true))
            synchronized(runtime.lock) {
                store.writeLegacy(file.name, ByteArray(SAMPLE_RATE * 2) { 17 })
                check(file.setLastModified(start - 10L * 86_400_000L))
                store.sweep()
                vault.deleteLocalActivityRecords(setOf(record))
                runtime.markActivityAudioPendingLocked()
            }
            assertThrows(UnknownAudioRange::class.java) { runtime.requireInitialized() }
            val original = file.readBytes()
            check(hold.delete())
            val notices = CopyOnWriteArrayList<String>()
            lateinit var strings: UiStrings
            lateinit var format: UiFormat
            compose.setContent {
                ProvideUiLocalization {
                    strings = uiStrings()
                    format = uiFormat()
                    TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                        Column(Modifier.safeDrawingPadding().width(320.dp).verticalScroll(rememberScrollState())) {
                            AudioStorageSettings(app) { notices.add(it) }
                        }
                    }
                }
            }
            compose.waitForIdle()
            fun text(id: Int) = compose.onNodeWithText(strings.text(id))
            compose.waitUntil(10_000) {
                compose.onAllNodesWithText(strings.text(R.string.finish_audio_clear_title)).fetchSemanticsNodes().isNotEmpty()
            }
            text(R.string.timeline_audio_cleanup_wait).assertExists()
            compose.onNode(hasText(strings.text(R.string.retry_audio_clear)) or hasText(strings.text(R.string.retry)))
                .performScrollTo().performClick()
            compose.waitUntil(10_000) { notices.isNotEmpty() }
            assertEquals(listOf(strings.text(R.string.finish_audio_clear_done)), notices.toList())
            text(R.string.timeline_audio_cleanup_wait).assertExists()
            text(R.string.finish_audio_clear_title).assertDoesNotExist()
            text(R.string.delete_local_audio).assertIsNotEnabled()
            assertEquals(record, vault.pendingActivityAudio().single().id)
            assertEquals(AudioCleanupProblem.UNKNOWN_RANGE, audio.cleanupProblem.value)
            assertArrayEquals(original, file.readBytes())
            assertFalse(obstruction.exists())
            // The option underneath still shows the current policy until the user confirms.
            // The dialog itself must identify the proposed duration and cancel without erasing.
            val proposed = format.retentionLabel(7)
            // The collapsing notice briefly covers this row. A second tap on
            // Retry must not change the policy as the row moves into place.
            compose.waitUntil(3_000) {
                compose.onAllNodes(hasText(proposed) and isEnabled()).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText(proposed).assertIsEnabled().performScrollTo().performClick()
            val question = strings.text(R.string.retention_shorten_title, proposed)
            compose.waitUntil(10_000) { compose.onAllNodesWithText(question).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText(question).assertIsDisplayed()
            text(R.string.cancel).performClick()
            compose.waitForIdle()
            assertEquals(0, app.prefs.retentionDays)
            assertEquals(record, vault.pendingActivityAudio().single().id)
            assertArrayEquals(original, file.readBytes())
        } finally {
            hold.delete()
            synchronized(runtime.lock) {
                store.removeAtomic(file)
                store.retryClear()
            }
            app.prefs.retentionDays = previousRetention
            runtime.requireInitialized()
        }
    }
}
