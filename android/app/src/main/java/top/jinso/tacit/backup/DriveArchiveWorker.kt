package top.jinso.tacit.backup

import android.content.Context
import android.os.SystemClock
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.DriveTarget
import top.jinso.tacit.data.Vault

// Scheduled from the existing periodic/direct-connection checks. The extra
// work has its own retry clock and never re-uploads the daily file on failure.
internal class DriveArchiveWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            DriveUploads.archive {
                val app = applicationContext as TacitApp
                val vault = app.vault
                val now = System.currentTimeMillis()
                val grant = vault.driveArchive()?.takeIf { it.plan.due(now) } ?: return@archive
                val attempt = ArchiveGrant(grant.drive, grant.plan.request(now), grant.session)
                val generation = vault.replaceArchive(grant, attempt.plan) ?: return@archive
                val context = currentCoroutineContext()
                fun active() {
                    context.ensureActive()
                    cloudCheck(vault.archiveChanges.value == generation, CloudIssue.CHANGED)
                }
                running.value = grant.drive.target
                try {
                    active()
                    val storage = app.sync.driveTransfer(grant.drive.target).archiveStorage(grant.session, ::active)
                    active()
                    PhoneBackupService(app).writeArchive(attempt, generation, storage, ::active)
                } catch (cancel: CancellationException) { throw cancel }
                catch (failure: Exception) {
                    context.ensureActive()
                    vault.replaceArchive(attempt, attempt.plan.failed(failure, System.currentTimeMillis()), generation)
                } finally { running.value = null }
            }
            Result.success()
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { Result.retry() }
    }

    companion object {
        private const val UPDATE = "phone-drive-archive"
        private const val WITHDRAW = "phone-drive-archive-withdraw"
        private val scheduledWithdrawal = AtomicLong(-5_000L)
        val running = MutableStateFlow<DriveTarget?>(null)

        fun ifDue(context: Context, vault: Vault) {
            if (vault.driveArchive()?.plan?.due(System.currentTimeMillis()) == true) {
                WorkManager.getInstance(context).enqueueUniqueWork(UPDATE, ExistingWorkPolicy.KEEP,
                    OneTimeWorkRequestBuilder<DriveArchiveWorker>().build())
            }
        }

        // A deletion is already durable in the vault. Coalesce the corresponding
        // tombstones, and let a fresh direct connection retry a missed withdrawal.
        fun afterWithdrawal(context: Context) {
            val previous = scheduledWithdrawal.get()
            val now = SystemClock.elapsedRealtime()
            if (now - previous < 5_000 || !scheduledWithdrawal.compareAndSet(previous, now)) return
            WorkManager.getInstance(context).enqueueUniqueWork(WITHDRAW, ExistingWorkPolicy.APPEND_OR_REPLACE,
                OneTimeWorkRequestBuilder<DriveArchiveWorker>().setInitialDelay(6, TimeUnit.SECONDS).build())
        }

        fun cancel(context: Context) {
            scheduledWithdrawal.set(-5_000L)
            WorkManager.getInstance(context).apply {
                cancelUniqueWork(UPDATE)
                cancelUniqueWork(WITHDRAW)
            }
        }

        suspend fun change(app: TacitApp, expected: ArchiveGrant, enable: Boolean) = withContext(Dispatchers.IO) {
            val next = if (enable) expected.plan.request() else expected.plan.copy(state = ArchiveState.STOPPED)
            checkNotNull(app.vault.replaceArchive(expected, next))
            val manager = WorkManager.getInstance(app)
            if (enable) {
                DriveBackupWorker.schedule(app)
                manager.enqueueUniqueWork(UPDATE, ExistingWorkPolicy.APPEND_OR_REPLACE,
                    OneTimeWorkRequestBuilder<DriveArchiveWorker>().build())
            } else cancel(app)
            Unit
        }
    }
}
