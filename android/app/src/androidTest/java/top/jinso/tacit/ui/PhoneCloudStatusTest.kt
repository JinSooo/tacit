package top.jinso.tacit.ui

import android.text.format.Formatter
import java.time.Instant
import java.time.ZoneId
import top.jinso.tacit.data.ComputerBackup
import top.jinso.tacit.data.DriveJoin
import top.jinso.tacit.data.DriveTarget
import top.jinso.tacit.sync.MacStatus
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.i18n.UiStrings

/** Only the status section. No vault, network or audio storage. */
class PhoneCloudStatusTest {
    @get:Rule val compose = createComposeRule()

    @Test fun findingLastYearsAudioNeverSelectsAnOlderTextVersionWithoutAChoice() {
        val end = Instant.parse("2026-12-31T12:42:00Z")
        val points = List(366) { i ->
            PhonePoint(i.toString(16).padStart(64, '0'), end.minusSeconds(i * 86400L).toEpochMilli(),
                if (i == 365) 2 else 0, PhoneScope.All)
        }
        var selected by mutableStateOf(points.first())
        val changes = mutableListOf<PhonePoint>()
        lateinit var s: UiStrings
        lateinit var format: UiFormat
        compose.setContent {
            ProvideUiLocalization(ZoneId.of("UTC")) {
                s = uiStrings()
                format = uiFormat()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp)) {
                        ArchivePointChoice(points, selected, true) {
                            selected = it
                            changes += it
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        fun item(id: Int) = compose.onNodeWithText(s.text(id))
        val latest = s.text(R.string.archive_latest, format.dateAndClock(points.first().time, true))
        compose.onNodeWithText(latest).assertIsDisplayed()
        item(R.string.archive_pick).performClick()
        compose.onNodeWithText(calendarMonthTitle(format.calendarMonth(points.first().time), format.lang, s))
            .performClick()
        item(R.string.archive_audio_only).assertDoesNotExist()
        item(R.string.archive_months).performClick()
        item(R.string.archive_audio_only).performClick()
        compose.onNodeWithText(s.quantity(R.plurals.archive_clips, 2, "2")).assertIsDisplayed()
        item(R.string.cancel).performClick()
        compose.onNodeWithText(latest).assertIsDisplayed()
        compose.runOnIdle { assertEquals(emptyList<PhonePoint>(), changes) }
        item(R.string.archive_pick).performClick()
        item(R.string.archive_audio_only).performClick()
        item(R.string.archive_select).performClick()
        compose.onNodeWithText(format.dateAndClock(points.last().time, true)).assertIsDisplayed()
        item(R.string.archive_return_latest).performClick()
        compose.onNodeWithText(latest).assertIsDisplayed()
        compose.runOnIdle { assertEquals(listOf(points.last(), points.first()), changes) }
    }

    @Test fun archiveNeedsItsOwnConsentAndNeverConfusesAWriteWithAnUpload() {
        val target = DriveTarget(SyncDestination("fixture", "fixture"), "01234567-89ab-4cde-8fab-0123456789ab")
        val now = System.currentTimeMillis()
        val daily = DrivePlan(target, newPhoneBackupKey(), state = DriveState.WRITTEN, last = now)
        var plan by mutableStateOf(DriveArchivePlan())
        val calls = mutableListOf<Boolean>()
        lateinit var strings: UiStrings
        lateinit var last: String
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                last = strings.text(R.string.archive_last, uiFormat().dateAndClock(now, false))
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp).verticalScroll(rememberScrollState())) {
                        DriveArchiveControls(ArchiveGrant(daily, plan, "a".repeat(64)), false, false) { enable ->
                            calls += enable
                            plan = if (enable) plan.request() else plan.copy(state = ArchiveState.STOPPED)
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        fun item(id: Int) = compose.onNodeWithText(strings.text(id))
        item(R.string.archive_enable).assertDoesNotExist()
        item(R.string.archive_title).performClick()
        item(R.string.archive_scope).performScrollTo().assertIsDisplayed()
        compose.runOnIdle { check(calls.isEmpty()) }
        item(R.string.archive_enable).performScrollTo().performClick()
        item(R.string.drive_waiting).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(last).assertDoesNotExist()
        compose.runOnIdle { plan = plan.published(now, "fake.epoch", PhoneLineCatalog("c".repeat(64), listOf("p"))) }
        compose.onNodeWithText(last).performScrollTo().assertIsDisplayed()
        val audit = ArchiveAudit("a".repeat(64), 0, 3)
        val passed = strings.quantity(R.plurals.archive_audited, audit.checked, countLabel(audit.checked))
        compose.onNodeWithText(passed).assertDoesNotExist()
        compose.runOnIdle { plan = plan.copy(audit = audit) }
        compose.onNodeWithText(passed).performScrollTo().assertIsDisplayed()
        compose.runOnIdle { plan = plan.copy(audit = audit.copy(problems = mapOf(audit.after to 0L))) }
        item(R.string.archive_audit_problem).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(passed).assertDoesNotExist()
        compose.onNodeWithText(last).performScrollTo().assertIsDisplayed()
        item(R.string.archive_title).performScrollTo().performClick()
        item(R.string.archive_stop).assertDoesNotExist()
        item(R.string.archive_recheck).performScrollTo().assertIsDisplayed()
        item(R.string.archive_title).performScrollTo().performClick()
        compose.runOnIdle { plan = plan.failed(CloudFailure(CloudIssue.FULL), now) }
        item(R.string.drive_full).performScrollTo().assertIsDisplayed()
        item(R.string.archive_stop).performScrollTo().performClick()
        item(R.string.archive_stop_body).assertIsDisplayed()
        compose.runOnIdle { assertEquals(listOf(true), calls) }
        compose.onNode(hasText(strings.text(R.string.archive_stop)) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
        compose.runOnIdle { assertEquals(listOf(true, false), calls) }
        item(R.string.archive_enable).performScrollTo().assertIsDisplayed()
    }

    @Test fun dailyBackupAloneCannotOfferLongTermStorageOrTransferAnEarlierConfirmation() {
        val target = DriveTarget(SyncDestination("fixture", "fixture"), "01234567-89ab-4cde-8fab-0123456789ab")
        val daily = DrivePlan(target, newPhoneBackupKey(), state = DriveState.WRITTEN)
        var offer by mutableStateOf<String?>(null)
        lateinit var strings: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    Column(Modifier.safeDrawingPadding().verticalScroll(rememberScrollState())) {
                        DriveArchiveControls(ArchiveGrant(daily, DriveArchivePlan(), offer), false, false) {
                            error("an unseen offer must never activate")
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        fun item(id: Int) = compose.onNodeWithText(strings.text(id))
        item(R.string.archive_access).assertIsDisplayed()
        item(R.string.archive_enable).assertDoesNotExist()
        compose.runOnIdle { offer = "a".repeat(64) }
        item(R.string.archive_title).performClick()
        item(R.string.archive_enable).performScrollTo().assertIsDisplayed()
        compose.runOnIdle { offer = "b".repeat(64) }
        item(R.string.archive_enable).assertDoesNotExist()
    }

    @Test fun joiningRequiresCopyAndConfirmationForOneOfferAndStoppingKeepsTheFile() {
        val destination = SyncDestination("green", "fixture")
        val now = Instant.parse("2026-06-11T04:05:00Z").toEpochMilli()
        fun status(slot: String? = null): MacStatus {
            val join = slot?.let { DriveJoin(it, now, 512) }
            return MacStatus("Desk", "", false, now, 0, emptyMap(), null,
                computerBackup = ComputerBackup("drive", now, 3, false, now, join),
                driveTarget = join?.let { DriveTarget(destination, it.slot) })
        }
        val first = status("01234567-89ab-4cde-8fab-0123456789ab")
        val other = status("98654321-abcd-4ef0-8a90-3456789abcde")
        var computer by mutableStateOf(status())
        var plan by mutableStateOf<DrivePlan?>(null)
        var running by mutableStateOf(false)
        val copies = mutableListOf<String>()
        var canCopy = false
        lateinit var strings: UiStrings
        lateinit var last: String
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                val format = uiFormat()
                last = strings.text(R.string.drive_last, format.dateAndClock(now, format.inAnotherYear(now)))
                TacitTheme(Appearance(DisplayMode.LIGHT, ThemeAccent.JADE)) {
                    CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 1.4f)) {
                        Column(Modifier.safeDrawingPadding().width(320.dp).verticalScroll(rememberScrollState())) {
                            DriveBackupControls(computer, plan, false, running, { copies += it; canCopy }) { plan = it }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        fun item(id: Int) = compose.onNodeWithText(strings.text(id))
        fun join() = compose.onNodeWithText(strings.text(R.string.drive_join, "Desk"))
        item(R.string.drive_allow).assertIsDisplayed()
        join().assertDoesNotExist()
        compose.runOnIdle { computer = first }
        join().performClick()
        item(R.string.drive_replace).performScrollTo().assertIsDisplayed()
        item(R.string.drive_copy).performScrollTo().performClick()
        item(R.string.drive_enable).assertDoesNotExist()
        compose.runOnIdle { canCopy = true }
        item(R.string.drive_copy).performClick()
        item(R.string.drive_enable).performScrollTo().assertIsDisplayed()
        compose.runOnIdle { computer = other }
        item(R.string.drive_enable).assertDoesNotExist()
        join().performScrollTo().performClick()
        item(R.string.drive_enable).assertDoesNotExist()
        item(R.string.drive_copy).performScrollTo().performClick()
        item(R.string.drive_enable).performScrollTo().performClick()
        compose.runOnIdle {
            val saved = checkNotNull(plan)
            assertEquals(other.driveTarget, saved.target)
            check(copies.last() == saved.key && copies[1] != saved.key)
        }
        item(R.string.drive_waiting).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(last).assertDoesNotExist()
        compose.runOnIdle { running = true }
        item(R.string.drive_progress).performScrollTo().assertIsDisplayed()
        item(R.string.drive_update).assertDoesNotExist()
        compose.runOnIdle {
            running = false
            plan = plan!!.copy(last = now, state = DriveState.WRITTEN, attempted = System.currentTimeMillis())
        }
        compose.onNodeWithText(last).performScrollTo().assertIsDisplayed()
        item(R.string.drive_update).performScrollTo().performClick()
        item(R.string.drive_waiting).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(last).performScrollTo().assertIsDisplayed()
        compose.runOnIdle { computer = first }
        item(R.string.drive_update).assertDoesNotExist()
        item(R.string.drive_paused).performScrollTo().performClick()
        compose.onNodeWithText(strings.text(R.string.drive_location, other.driveTarget!!.file)).performScrollTo().assertIsDisplayed()
        item(R.string.drive_stop).performScrollTo().performClick()
        item(R.string.drive_stop_body).assertIsDisplayed()
        compose.onNode(hasText(strings.text(R.string.drive_stop)) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
        compose.runOnIdle { check(plan == null) }
        join().performScrollTo().assertIsDisplayed()
    }

    @Test fun thePhoneSeesTheLastDirectObservationAndNeverPromisesThatTextIncludesItsAudio() {
        val now = Instant.parse("2026-06-11T04:05:00Z").toEpochMilli()
        val report = ComputerBackup("drive", now, 7L, false, now + 123_000)
        var current by mutableStateOf<ComputerBackup?>(report)
        lateinit var strings: UiStrings
        lateinit var stamp: String
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                val format = uiFormat()
                stamp = format.dateAndClock(now, format.inAnotherYear(now))
                TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) {
                    Column(Modifier.safeDrawingPadding().width(320.dp)) {
                        ComputerBackupSummary(MacStatus("Desk", "", false, now, 0, emptyMap(), null, computerBackup = current))
                    }
                }
            }
        }
        compose.waitForIdle()
        val count = strings.quantity(R.plurals.cloud_desktop_texts, 7, 7L)
        compose.onNodeWithText(strings.text(R.string.cloud_desktop_drive, stamp)).assertIsDisplayed()
        compose.onNodeWithText(count).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.cloud_desktop_audio)).assertIsDisplayed()
        compose.runOnIdle { current = report.copy(records = 0) }
        compose.onNodeWithText(strings.text(R.string.cloud_desktop_zero)).assertIsDisplayed()
        compose.runOnIdle { current = report.copy(problem = true) }
        compose.onNodeWithText(strings.text(R.string.cloud_desktop_error)).assertIsDisplayed()
        compose.onNodeWithText(count).assertDoesNotExist()
        compose.runOnIdle { current = null }
        compose.onNodeWithText(strings.text(R.string.cloud_desktop_unknown)).assertIsDisplayed()
        compose.onNodeWithText(strings.text(R.string.cloud_desktop_drive, stamp)).assertDoesNotExist()
        compose.runOnIdle { current = ComputerBackup("off", null, null, false, now) }
        compose.onNodeWithText(strings.text(R.string.cloud_desktop_off)).assertIsDisplayed()
    }

    @Test fun selectedRecordingDayStaysSeparateFromAllEvenAtLargeFontSizes() {
        val first = Instant.parse("2026-06-10T09:00:00Z").toEpochMilli()
        val zone = ZoneId.systemDefault()
        val point = PhonePoint("synthetic", first + 10 * 86_400_000L, 10, PhoneScope.All)
        val days = (0L until 10).map { n ->
            val at = first + 86_400_000 * n
            PhoneAudioDay(point, Instant.ofEpochMilli(at).atZone(zone).toLocalDate(), at, zone, listOf("clip$n"))
        }
        val choices = mutableListOf<PhoneAudioSelection>()
        lateinit var label: String
        lateinit var strings: UiStrings
        compose.setContent {
            ProvideUiLocalization {
                strings = uiStrings()
                label = uiFormat().calendarDate(days.last().first, true)
                TacitTheme(Appearance(DisplayMode.DARK, ThemeAccent.ULTRAMARINE)) {
                    CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 1.45f)) {
                        PhoneAudioPicker(point, days, false, {}, { choices += it })
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText(strings.text(R.string.cloud_audio_all)).performScrollTo().performClick()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(label))
        compose.onNodeWithText(label).assertIsDisplayed().performClick()
        compose.runOnIdle {
            assertEquals(listOf(null, days.last()), choices.map { it.day })
            assertEquals(listOf(point, point), choices.map { it.point })
        }
    }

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
