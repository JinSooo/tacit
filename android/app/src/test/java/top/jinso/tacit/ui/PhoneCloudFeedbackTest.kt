package top.jinso.tacit.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import top.jinso.tacit.R
import top.jinso.tacit.backup.*
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.TestStrings

class PhoneCloudFeedbackTest {
    private val account = CloudAccount(Provider.WEBDAV, "https://storage.example/dav/", "fixture", "test")

    @Test fun fileFailuresDoNotReportCloudSuccessOrHideUndiscardedOutput() {
        val failedRead = FileAction.INSPECT.failure(SecurityException())
        val failedWrite = FileAction.SAVE.failure(CloudFailure(CloudIssue.OUTPUT))
        assertEquals(R.string.phone_file_input, failedRead)
        assertEquals(R.string.phone_file_output, failedWrite)
        assertEquals(R.string.cloud_invalid, FileAction.RESTORE_TEXT.failure(CloudFailure(CloudIssue.INVALID)))
        val changed = CloudFailure(CloudIssue.CHANGED)
        changed.addSuppressed(java.io.IOException()) // A close failure alone does not mean discard failed.
        assertEquals(R.string.cloud_changed, FileAction.SAVE_AUDIO.failure(changed))
        changed.addSuppressed(IncompleteDocument())
        assertEquals(R.string.phone_archive_cleanup_failed, FileAction.SAVE_AUDIO.failure(changed))
        for (lang in listOf(AppLang.EN, AppLang.ZH)) {
            val strings = TestStrings(lang)
            assertTrue(strings.text(R.string.cloud_pan123_access).contains("WebDAV"))
            assertTrue(strings.text(R.string.phone_file_open).contains(".tacit-phone"))
            assertTrue(strings.text(failedWrite) != strings.text(R.string.phone_file_saved))
            assertTrue(strings.text(failedRead) != strings.text(R.string.cloud_success))
        }
    }

    @Test fun countsInCloudCleanupAndRestoreMatchTheSelectedQuantity() {
        val en = TestStrings(AppLang.EN)
        val zh = TestStrings(AppLang.ZH)
        for (n in listOf(0, 1, 2, 1200)) {
            val count = countLabel(n)
            val clips = en.quantity(R.plurals.cloud_point, n, "12:40", count)
            assertEquals("12:40 · $count audio " + if (n == 1) "clip" else "clips", clips)
            assertEquals("12:40 · $count 个录音片段", zh.quantity(R.plurals.cloud_point, n, "12:40", count))
            if (n == 0) continue // No old backups to remove uses the separate leftover-files prompt.
            val noun = if (n == 1) "backup" else "backups"
            val usage = en.quantity(R.plurals.cloud_used, n, count, "4 MB")
            assertTrue(usage.startsWith("$count available $noun ") && usage.contains("4 MB"))
            assertTrue(en.quantity(R.plurals.cloud_confirm, n, count).contains("$count old cloud $noun "))
            assertTrue(en.quantity(R.plurals.cloud_cleaned, n, count).endsWith("$count old $noun"))
            val keep = en.quantity(R.plurals.cloud_freed, n, "9 MB", count)
            assertTrue(keep.contains(if (n == 1) "the newest backup." else "the $count newest backups."))
            assertTrue(keep.contains("9 MB"))
            assertTrue(zh.quantity(R.plurals.cloud_freed, n, "9 MB", count).contains("最近 $count 份，预计可回收 9 MB"))
        }
    }

    @Test fun aFailedBackgroundBackupReplacesTheBlockedEstimateEvenWithoutANewRestorePoint() {
        val saved = PhoneProfile(account, "test", last = 123, clips = 4)
        for (issue in listOf(CloudIssue.AUDIO_CLEANUP, CloudIssue.OFFLINE)) {
            val failed = saved.updated(0, failure = issue)
            for (blocking in listOf(CloudIssue.BUSY, CloudIssue.CHANGED)) {
                val estimate = CloudProblem(blocking, CloudOperation.ESTIMATE)
                assertSame(estimate, estimate.afterRefresh(saved, saved))
                assertNull(estimate.afterRefresh(saved, failed))
                assertNull(estimate.afterRefresh(failed, PhoneProfile.from(failed.json())))
                assertNull(estimate.afterRefresh(saved, failed.withoutRestorePoint()))
                // StateFlow may coalesce the revocation and the second failure into a single refresh.
                val repeated = failed.withoutRestorePoint().updated(0, failure = issue)
                assertNull(estimate.afterRefresh(failed, repeated))
            }
        }
    }

    @Test fun onlyCurrentCleanupOffersTheTimelineRetryAndOldChangedErrorsRemainDistinct() {
        val last = PhoneProfile(account, "test", PhoneScope(false, false), last = 123)
        val stored = last.updated(0, failure = CloudIssue.AUDIO_CLEANUP).json()
        val failure = checkNotNull(PhoneProfile.from(stored).issue)
        assertEquals(R.string.cloud_audio_cleanup, failure.messageId(cleanupPending = true))
        assertEquals(R.string.cloud_audio_cleanup_backup, failure.messageId(cleanupPending = false))
        assertEquals(R.string.cloud_audio_cleanup_estimate, failure.messageId(cleanupPending = false, estimating = true))
        assertEquals(R.string.cloud_audio_cleanup, failure.messageId(cleanupPending = true, estimating = true))
        stored.remove("audioCleanup")
        val legacy = checkNotNull(PhoneProfile.from(stored).issue)
        assertEquals(R.string.cloud_changed, legacy.messageId(cleanupPending = false))
        assertEquals(R.string.cloud_changed, legacy.messageId(cleanupPending = true))
    }

    @Test fun aBusyBackupHidesOnlyTheInvitationToRetryAnEarlierCleanup() {
        for (estimating in listOf(true, false)) {
            assertNull(CloudIssue.AUDIO_CLEANUP.messageId(false, estimating, backupBusy = true))
            assertEquals(R.string.cloud_audio_cleanup, CloudIssue.AUDIO_CLEANUP.messageId(true, estimating, backupBusy = true))
            assertEquals(R.string.cloud_busy, CloudIssue.BUSY.messageId(false, estimating, backupBusy = true))
            assertEquals(R.string.cloud_offline, CloudIssue.OFFLINE.messageId(false, estimating, backupBusy = true))
        }
    }

    @Test fun manualBackupErrorsGiveWayToTheSavedResultWithoutClearingUnrelatedActions() {
        val prior = PhoneProfile(account, "test", last = 123)
        val failed = prior.updated(0, failure = CloudIssue.OFFLINE)
        val success = prior.updated(0, PhonePoint("fixture", 456, 0, PhoneScope.All))
        for (issue in listOf(CloudIssue.BUSY, CloudIssue.AUDIO_CLEANUP, CloudIssue.OFFLINE)) {
            val manual = CloudProblem(issue, CloudOperation.BACKUP)
            assertSame(manual, manual.afterRefresh(null, null))
            assertSame(manual, manual.afterRefresh(prior, prior))
            assertNull(manual.afterRefresh(prior, failed))
            assertNull(manual.afterRefresh(prior, success))
        }
        val other = CloudProblem(CloudIssue.OUTPUT)
        assertSame(other, other.afterRefresh(prior, failed))
        val estimate = CloudProblem(CloudIssue.ACCESS, CloudOperation.ESTIMATE)
        assertSame(estimate, estimate.afterRefresh(prior, failed))
    }

    @Test fun aLegacyTextOnlyRetryDoesNotResolveTheManualAudioFailure() {
        val text = PhoneScope(privateText = false, audio = false)
        val prior = PhoneProfile(account, "test", text, last = 123)
        val failed = prior.updated(0, failure = CloudIssue.AUDIO_CLEANUP)
        val textRetry = failed.updated(0, PhonePoint("text", 456, 0, text))
        val fullRetry = textRetry.updated(0, PhonePoint("all", 789, 2, PhoneScope.All))
        val manual = CloudProblem(CloudIssue.AUDIO_CLEANUP, CloudOperation.BACKUP)
        val pending = manual.afterRefresh(prior, failed)?.afterRefresh(failed, textRetry)
        assertSame(manual, pending)
        assertNull(pending?.afterRefresh(textRetry, fullRetry))
    }

    @Test fun onlyANewSuccessfulAudioBackupClearsTheOldCleanupWarning() {
        val old = PhoneProfile(account, "test", last = 123, issue = CloudIssue.AUDIO_CLEANUP)
        val problem = CloudProblem(CloudIssue.AUDIO_CLEANUP, CloudOperation.ESTIMATE)
        val success = PhoneProfile(account, "test", last = 456)
        assertSame(problem, problem.afterRefresh(old, old.withoutRestorePoint()))
        assertSame(problem, problem.afterRefresh(old, PhoneProfile(account, "test", last = 123)))
        assertSame(problem, problem.afterRefresh(old, success.updated(0, failure = CloudIssue.OFFLINE)))
        assertSame(problem, problem.afterRefresh(old, PhoneProfile(account, "test", PhoneScope(true, false), last = 456)))
        assertNull(problem.afterRefresh(old, success))
        val manual = problem.copy(operation = CloudOperation.BACKUP)
        assertSame(manual, manual.afterRefresh(old, PhoneProfile(account, "test", PhoneScope(true, false), last = 456)))
        assertNull(manual.afterRefresh(old, success))
        for (issue in listOf(CloudIssue.BUSY, CloudIssue.CHANGED)) {
            val blocked = CloudProblem(issue, CloudOperation.ESTIMATE)
            assertNull(blocked.afterRefresh(old, success))
            assertSame(blocked, blocked.afterRefresh(old, old))
            assertSame(blocked, blocked.afterRefresh(success, success.withoutRestorePoint()))
            assertNull(blocked.afterRefresh(old, old.withoutRestorePoint()))
            val otherOperation = CloudProblem(issue)
            assertSame(otherOperation, otherOperation.afterRefresh(old, success))
        }
        val unrelated = CloudProblem(CloudIssue.OUTPUT)
        assertSame(unrelated, unrelated.afterRefresh(old, success))
    }
}
