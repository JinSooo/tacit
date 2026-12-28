package top.jinso.tacit.ui

import android.text.format.Formatter
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.audio.BackupCleanup
import top.jinso.tacit.backup.*
import top.jinso.tacit.data.Appearance
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

/** Only the status section. No vault, network or audio storage. */
class PhoneCloudStatusTest {
    @get:Rule val compose = createComposeRule()

    @Test fun interruptedBackupRequiresConfirmationForTheSameRestorePoint() {
        var receipt by mutableStateOf("fixture-a")
        var busy by mutableStateOf(false)
        val withdrawn = mutableListOf<String>()
        lateinit var strings: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) {
                    val density = LocalDensity.current
                    CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale = 1.5f)) {
                        Column(Modifier.safeDrawingPadding().width(320.dp)) {
                            InterruptedPhoneBackup(receipt, busy) { withdrawn += receipt }
                        }
                    }
                }
            }
        }
        fun item(id: Int) = compose.onNodeWithText(strings.text(id))
        compose.waitForIdle()
        item(R.string.cloud_interrupted).assertIsDisplayed()
        item(R.string.cloud_withdraw).performClick()
        item(R.string.cloud_withdraw_body).assertIsDisplayed()
        item(R.string.cancel).assertIsDisplayed().performClick()
        item(R.string.cloud_withdraw_confirm).assertDoesNotExist()
        item(R.string.cloud_withdraw).performClick()
        compose.runOnIdle { receipt = "fixture-b" }
        item(R.string.cloud_withdraw_confirm).assertDoesNotExist()
        item(R.string.cloud_withdraw).performClick()
        compose.runOnIdle { busy = true }
        item(R.string.cloud_withdraw_confirm).assertIsNotEnabled()
        item(R.string.cancel).performClick()
        item(R.string.cloud_withdraw).assertIsNotEnabled()
        compose.runOnIdle {
            assertEquals(emptyList<String>(), withdrawn)
            busy = false
        }
        item(R.string.cloud_withdraw).performClick()
        item(R.string.cloud_withdraw_confirm).assertIsDisplayed().performClick()
        item(R.string.cloud_withdraw_confirm).assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf("fixture-b"), withdrawn) }
    }

    @Test fun aSuccessfulEstimateKeepsBackupHistoryAndOnlyLiveCleanupPointsToTheTimeline() {
        val account = CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", "test")
        val prior = PhoneProfile(account, "test", last = 1_796_000_000_000L, clips = 4)
        val estimate = BackupUsage(1, 1024, 512, 768)
        var profile by mutableStateOf(prior.updated(0, failure = CloudIssue.AUDIO_CLEANUP))
        var cleanup by mutableStateOf(BackupCleanup(true))
        val window = prior.last until prior.last + 120_000
        lateinit var review: String
        var usage by mutableStateOf<BackupUsage?>(null)
        var estimateMessage by mutableStateOf<Int?>(R.string.cloud_busy)
        var running by mutableStateOf(false)
        lateinit var strings: UiStrings
        lateinit var last: String
        lateinit var added: String
        lateinit var used: String
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                val format = uiFormat()
                review = format.backupWindow(window)
                last = strings.text(R.string.cloud_last, format.dateAndClock(prior.last, format.inAnotherYear(prior.last)),
                    strings.quantity(R.plurals.conversation_recordings, prior.clips, "4"))
                val context = LocalContext.current
                used = strings.quantity(R.plurals.cloud_used, estimate.versions, "1", Formatter.formatFileSize(context, estimate.used))
                added = strings.text(R.string.cloud_added, Formatter.formatFileSize(context, estimate.added),
                    Formatter.formatFileSize(context, estimate.upload))
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp)) {
                        CloudBackupStatus(profile, usage, cleanup, estimateMessage, backupBusy = running)
                    }
                }
            }
        }
        compose.waitForIdle()
        fun note(id: Int) = compose.onNodeWithText(strings.text(id))
        note(R.string.cloud_audio_cleanup).assertIsDisplayed()
        compose.onNodeWithText(last).assertIsDisplayed()
        compose.runOnIdle { cleanup = BackupCleanup(true, window) }
        note(R.string.cloud_audio_cleanup).assertDoesNotExist()
        compose.onNodeWithText(review).assertIsDisplayed()
        note(R.string.cloud_audio_cleanup_review).assertIsDisplayed()
        compose.runOnIdle {
            profile = prior
            cleanup = BackupCleanup(true, window, keepForever = true)
        }
        note(R.string.cloud_audio_cleanup_review).assertDoesNotExist()
        note(R.string.cloud_audio_cleanup_review_kept).assertIsDisplayed()
        compose.onNodeWithText(review).assertIsDisplayed()
        compose.runOnIdle {
            profile = prior.updated(0, failure = CloudIssue.AUDIO_CLEANUP)
            cleanup = BackupCleanup(false)
        }
        note(R.string.cloud_audio_cleanup_review_kept).assertDoesNotExist()
        compose.onNodeWithText(review).assertDoesNotExist()
        // A concurrent job still owns the backup lock. Do not invite an immediate retry.
        note(R.string.cloud_audio_cleanup_backup).assertDoesNotExist()
        compose.onNodeWithText(last).assertIsDisplayed()
        compose.runOnIdle {
            estimateMessage = null
            usage = estimate
        }
        note(R.string.cloud_audio_cleanup).assertDoesNotExist()
        note(R.string.cloud_audio_cleanup_backup).assertIsDisplayed()
        compose.onNodeWithText(last).assertIsDisplayed()
        compose.onNodeWithText(used).assertIsDisplayed()
        compose.onNodeWithText(added).assertIsDisplayed()
        compose.runOnIdle { running = true }
        note(R.string.cloud_audio_cleanup_backup).assertDoesNotExist()
        compose.onNodeWithText(last).assertIsDisplayed()
        compose.runOnIdle {
            running = false
            profile = prior.withoutRestorePoint().updated(0, failure = CloudIssue.OFFLINE)
            usage = null
            estimateMessage = R.string.cloud_changed
        }
        compose.onNodeWithText(last).assertDoesNotExist()
        note(R.string.cloud_no_restore_point).assertIsDisplayed()
        note(R.string.cloud_offline).assertIsDisplayed()
        note(R.string.cloud_audio_cleanup_backup).assertDoesNotExist()
    }
}
